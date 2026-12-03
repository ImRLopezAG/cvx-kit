/* oxlint-disable anti-slop/no-runtime-typeof -- Validate primitive fields received from another tab. */
export type SyncInvalidation = Readonly<
	{
		scope: string
		origin: string
	} & (
		| { kind: 'invalidate' | 'evict'; identity: string | null; refresh?: boolean }
		| { kind: 'recover'; identity: string }
		| { kind: 'queue'; identity: null }
		/** Retirement targets lifetimes bound before this durable epoch. */
		| { kind: 'retire'; identity: null; epoch: number; storageReplaced?: boolean }
	)
>
/** Delivery preserves publication order per origin. Null invalidates the scope. Invalidate identities
 * are refusal keys (legacy snapshot keys are normalized to their refusal identity).
 * Recover requests a fresh local server answer; it never grants authorization.
 * Eviction identities are concrete storage keys and never revoke authorization.
 * Retire is terminal for every currently open session of the scope; its identity is null.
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
	if (
		!('kind' in message) ||
		typeof message.kind !== 'string' ||
		!['invalidate', 'evict', 'retire', 'recover', 'queue'].includes(message.kind)
	)
		return false
	if (
		message.kind === 'retire' &&
		(!('epoch' in message) ||
			typeof message.epoch !== 'number' ||
			!Number.isSafeInteger(message.epoch) ||
			message.epoch < 1)
	)
		return false
	if ('refresh' in message && typeof message.refresh !== 'boolean') return false
	if (!('identity' in message)) return false
	if (message.identity === null)
		return message.kind === 'invalidate' || message.kind === 'retire' || message.kind === 'queue'
	if (message.kind === 'retire' || message.kind === 'queue') return false
	if (
		typeof message.identity !== 'string' ||
		message.identity.length === 0 ||
		message.identity.length > 65536
	)
		return false
	try {
		if (message.identity.startsWith('refusal:')) {
			const parts = JSON.parse(message.identity.slice(8))
			return (
				Array.isArray(parts) &&
				parts.length === 3 &&
				parts[0] === scope &&
				typeof parts[1] === 'string' &&
				parts[2] !== null &&
				typeof parts[2] === 'object' &&
				!Array.isArray(parts[2])
			)
		}
		if (message.kind === 'recover') return false
		const parts = JSON.parse(message.identity)
		return Array.isArray(parts) && parts.length === 9 && parts[0] === 1 && parts[1] === scope
	} catch {
		return false
	}
}
