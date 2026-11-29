export type SyncInvalidation = Readonly<{
	scope: string
	identity: string | null
	origin: string
	kind: 'invalidate' | 'evict'
}>
/** Delivery preserves publication order. Null invalidates the scope. Invalidate identities
 * are refusal keys (legacy snapshot keys are normalized to their refusal identity).
 * Eviction identities are concrete storage keys and never revoke authorization.
 */
export interface SyncInvalidationChannel {
	publish(message: SyncInvalidation): void
	subscribe(receive: (message: SyncInvalidation) => void): () => void
}
/** Synchronous invalidation for sessions sharing a store in one process. */
export function createMemoryInvalidationChannel(): SyncInvalidationChannel {
	const listeners = new Set<(message: SyncInvalidation) => void>()
	return {
		publish(message) {
			// A subscriber added during delivery must not receive the message already being delivered.
			// oxlint-disable-next-line unicorn/no-useless-spread -- Snapshot the recipients before callbacks can change them.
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
