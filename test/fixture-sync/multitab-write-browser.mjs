import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'
import { restartClientQueries } from '../../src/sync/client'

/** Each invocation lives in a distinct document; only IndexedDB and the server are shared. */
export async function multitabWriteBrowser({ sdk, name, tab, serverLedger, prediction = true }) {
	const sockets = new Map(),
		events = [],
		outcomes = [],
		issued = [],
		stored = []
	let next = 0
	let online = true
	class Socket {
		readyState = 0
		constructor() {
			this.id = ++next
			sockets.set(this.id, this)
			this.open()
		}
		open() {
			if (!online) return
			setTimeout(() => {
				if (online && this.readyState === 0) {
					this.readyState = 1
					this.onopen?.()
				}
			}, 500)
		}
		send(raw) {
			void globalThis.phase27bWire({
				tab,
				socket: this.id,
				message: JSON.parse(raw),
			})
		}
		close() {
			this.readyState = 3
			events.push({
				type: 'socket-close',
				tab,
				socket: this.id,
				at: Date.now(),
			})
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: 'query restart' }))
		}
	}
	globalThis.phase27bReceive = ({ socket, message }) => {
		const target = sockets.get(socket)
		if (target?.readyState === 1) target.onmessage?.({ data: JSON.stringify(message) })
	}
	const SDK = sdk === 'simple' ? ConvexClient : ConvexReactClient
	const client = new SDK('https://multitab-write.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const adapter = await indexedDbAdapter({ name })
	const kit = createKit({ client, adapter, scope: 'A', serverLedger })
	const mutation = makeFunctionReference('multitab:write')
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference('multitab:rows'),
		mutations: {
			write: {
				mutation,
				optimistic: prediction
					? (args, tx) =>
							tx.update('row', (row) => {
								row.name = args.name
							})
					: undefined,
			},
		},
	})
	client.setAuth(
		async () => 'viewer-A',
		() => {},
	)
	void rows
		.preload()
		.catch((error) => events.push({ type: 'preload-error', message: error.message }))
	const state = () => ({
		...rows.utils.getWriteState(),
		status: rows.utils.getState().status,
	})
	globalThis.phase27b = {
		state,
		setScope: (scope) => kit.setScope(scope),
		setOnline(value) {
			online = value
			for (const socket of sockets.values()) {
				if (!online && socket.readyState === 1) socket.close()
				else if (online && socket.readyState === 0) socket.open()
			}
		},
		restart() {
			const result = restartClientQueries(client)
			events.push({ type: 'restart', tab, result, at: Date.now() })
			return result
		},
		issue(index) {
			const kind = index % 2 === 0 ? 'kit' : 'native'
			issued.push({ index, kind, tab, at: Date.now(), state: state() })
			const args = { index, name: 'write-' + index }
			const result = kind === 'kit' ? rows.mutations.write(args) : client.mutation(mutation, args)
			if (kind === 'kit')
				void result.stored.then(
					() => stored.push({ index, success: true }),
					(error) =>
						stored.push({
							index,
							success: false,
							message: error.message,
							code: error.code,
						}),
				)
			void result.then(
				(value) =>
					outcomes.push({
						index,
						kind,
						issuingTab: tab,
						success: true,
						result: value,
						at: Date.now(),
					}),
				(error) =>
					outcomes.push({
						index,
						kind,
						issuingTab: tab,
						success: false,
						message: error.message,
						code: error.code,
						at: Date.now(),
					}),
			)
		},
		snapshot() {
			return {
				tab,
				state: state(),
				issued,
				outcomes,
				stored,
				events,
				connections: next,
			}
		},
		async close() {
			await kit.close()
			await client.close()
			await adapter.close()
		},
	}
}
