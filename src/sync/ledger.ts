import { normalizeError } from '../normalize-error'
import { ScopeRetiredError } from './opened-scopes'

type Kind = 'load' | 'cache' | 'invalidation' | 'ack' | 'purge' | 'cleanup' | 'retry' | 'queue'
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
	const listeners = new Set<() => void>()
	const notify = () => {
		for (const listener of listeners) listener()
	}
	let sequence = 0
	let recoveredThrough = 0
	const latest = new Map<string, Work>()
	const pending = new Set<Work>()
	const matches = (work: Work, keys?: readonly string[]) =>
		!keys || !work.keys || work.keys.some((key) => keys.includes(key))
	function error(
		keys?: readonly string[],
		fatalOnly = false,
		ignore?: (cause: unknown) => boolean,
	) {
		for (const work of latest.values())
			if (
				matches(work, keys) &&
				(!fatalOnly || work.fatal) &&
				work.error !== undefined &&
				!ignore?.(work.error)
			)
				return work.error
	}
	return {
		checkpoint: () => sequence,
		subscribe(listener: () => void) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		error,
		run<T>(
			id: string,
			kind: Kind,
			keys: readonly string[] | undefined,
			action: () => Promise<T>,
			barrier = true,
		): Promise<T> {
			const work: Work = {
				sequence: ++sequence,
				kind,
				keys,
				barrier,
				fatal: false,
			}
			function complete() {
				const previous = latest.get(id)
				// Cancellation neither recovers a failure nor supersedes a successful retry.
				if (
					work.error instanceof ScopeRetiredError &&
					previous &&
					!(previous.error instanceof ScopeRetiredError)
				)
					return
				if (
					(kind === 'cleanup' || work.sequence > recoveredThrough) &&
					(work.sequence >= (previous?.sequence ?? 0) ||
						previous?.error instanceof ScopeRetiredError)
				)
					latest.set(id, work)
			}
			pending.add(work)
			const promise = (async () => {
				try {
					const result = await action()
					// False denotes a fenced/skipped cache write, never a recovered storage operation.
					if (result !== false) {
						work.error = result instanceof Error ? result : undefined
						work.fatal = false
						complete()
					}
					return result
				} catch (cause) {
					work.error = normalizeError(
						cause,
						'PERSISTENCE_FAILED',
						'Persistence operation failed without an error',
					)
					work.fatal = barrier
					complete()
					throw work.error
				} finally {
					pending.delete(work)
					notify()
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
			notify()
		},
		recovered(through: number) {
			recoveredThrough = Math.max(recoveredThrough, through)
			for (const [id, work] of latest)
				if (work.sequence <= through && !pending.has(work) && work.kind !== 'cleanup')
					latest.delete(id)
			notify()
		},
		async wait(keys?: readonly string[], ignore?: (cause: unknown) => boolean) {
			// Recheck after every await: a completion can enqueue more durable work.
			for (;;) {
				const jobs = [...pending].filter((work) => work.barrier && matches(work, keys))
				if (!jobs.length) break
				await Promise.allSettled(jobs.map((work) => work.pending!))
			}
			const cause = error(keys, true, ignore)
			if (cause !== undefined) throw cause
		},
	}
}
