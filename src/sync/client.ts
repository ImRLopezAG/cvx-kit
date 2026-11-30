/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- The client boundary preserves SDK lifecycle provenance independently of server error text. */
import type { KitClient } from './collection'

/** Created only at the local SDK boundary, never inferred from a server's message. */
export class LocalClientError extends Error {}
const boundaries = new WeakMap<KitClient, KitClient>()
/** Observe close before the SDK can abandon outstanding query promises. */
export function clientBoundary(client: KitClient): KitClient {
	const previous = boundaries.get(client)
	if (previous) return previous
	const listeners = new Set<() => void>()
	let closed = 'closed' in client && client.closed === true
	const closedError = () => new LocalClientError('The Convex client is closed')
	const hasClose = 'close' in client && typeof client.close === 'function'
	if ('close' in client && typeof client.close === 'function') {
		const close = client.close.bind(client)
		client.close = (...args: unknown[]) => {
			closed = true
			for (const listener of listeners) listener()
			return close(...args)
		}
	}
	const boundary: KitClient = {
		onUpdate(ref, args, receive, fail) {
			if (closed) {
				queueMicrotask(() => fail?.(closedError()))
				return subscription(() => {})
			}
			const onClose = () => fail?.(closedError())
			listeners.add(onClose)
			try {
				let release: () => void
				if ('onUpdate' in client) release = client.onUpdate(ref, args, receive, fail)
				else {
					const watch = client.watchQuery(ref, args)
					const notify = () => {
						if (closed) return
						try {
							const result = watch.localQueryResult()
							if (result !== undefined) receive(result)
						} catch (error) {
							fail?.(error instanceof Error ? error : new Error(String(error)))
						}
					}
					release = watch.onUpdate(notify)
					notify()
				}
				return subscription(() => {
					listeners.delete(onClose)
					release()
				})
			} catch (error) {
				listeners.delete(onClose)
				throw closed ? closedError() : error
			}
		},
		connectionState: () =>
			closed
				? { isWebSocketConnected: false }
				: (client.connectionState?.() ?? { isWebSocketConnected: true }),
	}
	if (client.query) {
		// Custom transports without a close lifecycle retain their explicit one-shot read.
		if (!hasClose) boundary.query = client.query.bind(client)
		else
			boundary.query = (ref, args) =>
				new Promise((resolve, reject) => {
					if (closed) {
						reject(closedError())
						return
					}
					let release: (() => void) | undefined
					let settled = false
					const finish = (complete: () => void) => {
						if (settled) return
						settled = true
						listeners.delete(onClose)
						try {
							complete()
						} finally {
							release?.()
						}
					}
					const receive = (value: Parameters<typeof resolve>[0]) => finish(() => resolve(value))
					const fail = (error: unknown) => finish(() => reject(error))
					const onClose = () => fail(closedError())
					listeners.add(onClose)
					try {
						// Capture outcomes synchronously at the subscription boundary, before the
						// SDK's async query promise can adopt them or local close can abandon it.
						if ('onUpdate' in client) {
							const watch = client.onUpdate(ref, args, receive, fail)
							release = watch
							if (settled) release()
							else {
								const value = watch.getCurrentValue()
								if (value !== undefined) receive(value)
							}
						} else {
							const watch = client.watchQuery(ref, args)
							const notify = () => {
								if (settled) return
								try {
									const value = watch.localQueryResult()
									if (value !== undefined) receive(value)
								} catch (error) {
									fail(error)
								}
							}
							release = watch.onUpdate(notify)
							if (settled) release()
							else notify()
						}
					} catch (error) {
						fail(error)
					}
				})
	}
	if (client.mutation) boundary.mutation = client.mutation.bind(client)
	if (client.subscribeToConnectionState)
		boundary.subscribeToConnectionState = (listener) =>
			closed ? () => {} : client.subscribeToConnectionState!(listener)
	boundaries.set(client, boundary)
	return boundary
}

function subscription(release: () => void) {
	return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
}
