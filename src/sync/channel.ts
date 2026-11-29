/* oxlint-disable anti-slop/no-runtime-typeof -- Validate primitive fields received from another tab. */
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

/** Validate peer input before it reaches session state. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- BroadcastChannel delivers untrusted structured-clone values.
export function validInvalidation(message: unknown, scope: string): message is SyncInvalidation {
	if (!(message instanceof Object)) return false
	if (!('scope' in message) || message.scope !== scope) return false
	if (
		!('origin' in message) ||
		typeof message.origin !== 'string' ||
		!message.origin ||
		message.origin.length > 128
	)
		return false
	if (!('kind' in message) || !['invalidate', 'evict'].includes(String(message.kind))) return false
	if (!('identity' in message)) return false
	return message.identity === null
		? message.kind === 'invalidate'
		: typeof message.identity === 'string' &&
				message.identity.length > 0 &&
				message.identity.length <= 65536
}
