type Kind = 'load' | 'cache' | 'invalidation' | 'ack' | 'purge' | 'cleanup' | 'retry'
type Work = {
	sequence: number
	kind: Kind
	keys?: readonly string[]
	error?: unknown
	fatal: boolean
	pending?: Promise<unknown>
	barrier: boolean
}

/** Session durability status. Ordering queues and retry intents do not own error state. */
export function durabilityLedger() {
	let sequence = 0
	const latest = new Map<string, Work>()
	const pending = new Set<Work>()
	const matches = (work: Work, keys?: readonly string[]) =>
		!keys || !work.keys || work.keys.some((key) => keys.includes(key))
	function error(keys?: readonly string[], fatalOnly = false) {
		for (const work of latest.values())
			if (matches(work, keys) && (!fatalOnly || work.fatal) && work.error !== undefined)
				return work.error
	}
	return {
		checkpoint: () => sequence,
		error,
		run<T>(
			id: string,
			kind: Kind,
			keys: readonly string[] | undefined,
			action: () => Promise<T>,
			barrier = true,
		): Promise<T> {
			const previous = latest.get(id)
			const work: Work = {
				sequence: ++sequence,
				kind,
				keys,
				barrier,
				error: previous?.error,
				fatal: previous?.fatal ?? false,
			}
			latest.set(id, work)
			pending.add(work)
			const promise = (async () => {
				try {
					const result = await action()
					// False denotes a fenced/skipped cache write, never a recovered storage operation.
					if (result !== false) {
						work.error = result instanceof Error ? result : undefined
						work.fatal = false
					}
					return result
				} catch (cause) {
					work.error = cause
					work.fatal = barrier
					throw cause
				} finally {
					pending.delete(work)
				}
			})()
			work.pending = promise
			void promise.catch(() => {})
			return promise
		},
		report(id: string, keys: readonly string[], cause: unknown) {
			latest.set(id, {
				sequence: ++sequence,
				kind: 'cache',
				keys,
				error: cause,
				fatal: false,
				barrier: false,
			})
		},
		recovered(through: number) {
			for (const [id, work] of latest)
				if (work.sequence <= through && !pending.has(work) && work.kind !== 'cleanup')
					latest.delete(id)
		},
		async wait(keys?: readonly string[]) {
			// Recheck after every await: a completion can enqueue more durable work.
			for (;;) {
				const jobs = [...pending].filter((work) => work.barrier && matches(work, keys))
				if (!jobs.length) break
				await Promise.allSettled(jobs.map((work) => work.pending!))
			}
			const cause = error(keys, true)
			if (cause !== undefined) throw cause
		},
	}
}
