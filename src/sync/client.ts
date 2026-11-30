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
	// True once every rejection the SDK settled before close() has been delivered. A query
	// rejection that was already settled when the host closed the client is a server answer and
	// keeps its own error; only rejections settled from close() onwards are local.
	let abandoned = closed
	const closedError = () => new LocalClientError('The Convex client is closed')
	if ('close' in client && typeof client.close === 'function') {
		const close = client.close.bind(client)
		client.close = (...args: unknown[]) => {
			closed = true
			queueMicrotask(() => {
				abandoned = true
			})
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
	if (client.query)
		boundary.query = (ref, args) =>
			new Promise((resolve, reject) => {
				if (closed) {
					reject(closedError())
					return
				}
				// Queued behind the `abandoned` marker, so an already settled native rejection wins.
				const onClose = () => queueMicrotask(() => reject(closedError()))
				listeners.add(onClose)
				try {
					Promise.resolve(client.query!(ref, args))
						.then(resolve, (error) => reject(abandoned ? closedError() : error))
						.finally(() => listeners.delete(onClose))
				} catch (error) {
					listeners.delete(onClose)
					reject(closed ? closedError() : error)
				}
			})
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
