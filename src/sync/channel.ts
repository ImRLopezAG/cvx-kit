export type SyncInvalidation = Readonly<{ scope: string; identity: string | null; origin: string }>
/** Delivery must preserve publication order. Null identity invalidates the whole scope. */
export interface SyncInvalidationChannel {
	publish(message: SyncInvalidation): void
	subscribe(receive: (message: SyncInvalidation) => void): () => void
}
/** Synchronous invalidation for sessions sharing a store in one process. */
export function createMemoryInvalidationChannel(): SyncInvalidationChannel {
	const listeners = new Set<(message: SyncInvalidation) => void>()
	return {
		publish(message) {
			for (const listener of [...listeners]) listener(message)
		},
		subscribe(receive) {
			listeners.add(receive)
			return () => {
				listeners.delete(receive)
			}
		},
	}
}
