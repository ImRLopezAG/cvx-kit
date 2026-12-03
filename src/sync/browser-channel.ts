/* oxlint-disable anti-slop/no-runtime-typeof -- Validate untrusted BroadcastChannel fields at the transport boundary. */
import { validInvalidation, type SyncInvalidationChannel } from './channel'
import { PersistenceUnavailableError } from './unavailable'

/** One bounded channel connection; storage markers remain the durable truth. */
export function createBrowserInvalidationChannel(
	name = 'cvx-kit-sync',
): SyncInvalidationChannel & { close(): void } {
	const listeners = new Set<Parameters<SyncInvalidationChannel['subscribe']>[0]>()
	if (!globalThis.BroadcastChannel)
		throw new PersistenceUnavailableError(
			'unsupported',
			'BroadcastChannel is unavailable; supply a host invalidation channel',
		)
	const channel = new BroadcastChannel('cvx-kit-sync:' + name)
	channel.onmessage = (event) => {
		// Validation includes each receiver's scope again by the collection session.
		const data = event.data
		if (
			!(data instanceof Object) ||
			!('scope' in data) ||
			typeof data.scope !== 'string' ||
			!validInvalidation(data, data.scope)
		)
			return
		for (const receive of new Set(listeners)) receive(data)
	}
	return {
		publish(message) {
			channel.postMessage(message)
			for (const receive of new Set(listeners)) receive(message)
		},
		subscribe(receive) {
			listeners.add(receive)
			return () => {
				listeners.delete(receive)
			}
		},
		close() {
			listeners.clear()
			channel.close()
		},
	}
}
