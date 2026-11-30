/** Cached external-store snapshots. Notify only after the collection transaction is published. */
export function observableSnapshot<S extends object>(read: () => S) {
	let snapshot: S | undefined
	const listeners = new Set<() => void>()
	function get() {
		const next = read()
		// SAFETY: Object.keys enumerates only the own fields of this internal state record.
		if (
			!snapshot ||
			Object.keys(next).some((key) => !Object.is(next[key as keyof S], snapshot![key as keyof S]))
		)
			snapshot = next
		return snapshot
	}
	let announced = get()
	return {
		get,
		notify() {
			const next = get()
			if (next === announced) return
			announced = next
			for (const listener of listeners) listener()
		},
		subscribe(listener: () => void) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}
