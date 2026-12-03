/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-chained-type-assertions, typescript/no-this-alias -- The inert wire intentionally erases the WebSocket constructor while retaining real SDK query state. */
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { convexToJson, type Value } from 'convex/values'

/** Real SDK state machine with only WebSocket delivery controlled. */
export function nativeClient(kind: 'simple' | 'react') {
	let socket!: Socket
	let disconnected: Socket | undefined
	let connections = 0
	type Add = {
		type: string
		queryId: number
		args: {
			paginationOpts?: { id?: number; cursor: string | null; numItems: number; endCursor?: string }
		}[]
	}
	type Message = {
		requestId?: number
		baseVersion?: number
		type: string
		newVersion: number
		modifications: Add[]
	}
	class Socket {
		onopen?: () => void
		onmessage?: (event: { data: string }) => void
		onclose?: (event: { reason: string; code: number }) => void
		readyState = 1
		sent: Message[] = []
		constructor() {
			connections++
			socket = this
		}
		send(value: string) {
			this.sent.push(JSON.parse(value))
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ reason: '', code: 1000 }))
		}
	}
	// SAFETY: the fixture implements the WebSocket methods used by the SDK.
	const options = {
		webSocketConstructor: Socket as unknown as typeof WebSocket,
		logger: false as const,
		unsavedChangesWarning: false,
	}
	const client =
		kind === 'simple'
			? new ConvexClient('https://test.convex.cloud', options)
			: new ConvexReactClient('https://test.convex.cloud', options)
	let version = { querySet: 0, identity: 0, ts: timestamp(0) }
	let tick = 0
	return {
		client,
		connections: () => connections,
		open: () => socket?.onopen?.(),
		disconnect() {
			disconnected = socket
			socket.readyState = 3
			socket.onclose?.({ reason: '', code: 1006 })
		},
		async reconnect() {
			for (let i = 0; socket === disconnected && i < 500; i++)
				await new Promise((resolve) => setTimeout(resolve, 10))
			if (socket === disconnected) throw new Error('Native SDK did not reconnect')
			version = { querySet: 0, identity: 0, ts: timestamp(0) }
			socket.onopen?.()
		},
		adds: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications)
				.filter((m) => m.type === 'Add'),
		mutations: () => socket.sent.filter((m) => m.type === 'Mutation'),
		resolveMutation(requestId?: number) {
			const message = socket.sent
				.filter((m) => m.type === 'Mutation')
				.findLast((m) => requestId === undefined || m.requestId === requestId)!
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'MutationResponse',
					requestId: message.requestId,
					success: true,
					result: null,
					ts: timestamp(tick + 1),
					logLines: [],
				}),
			})
		},
		rejectMutation() {
			const message = socket.sent.filter((m) => m.type === 'Mutation').at(-1)!
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'MutationResponse',
					requestId: message.requestId,
					success: false,
					result: 'rejected',
					logLines: [],
				}),
			})
		},
		removes: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications)
				.filter((m) => m.type === 'Remove'),
		transition(
			queryId: number,
			outcome: 'failure' | 'success',
			value: unknown = [],
			errorData: Value = { code: 'FORBIDDEN' },
			unchanged = false,
		) {
			const endVersion = {
				querySet: socket.sent.filter((m) => m.type === 'ModifyQuerySet').at(-1)!.newVersion,
				identity:
					(socket.sent.filter((m) => m.type === 'Authenticate').at(-1)?.baseVersion ?? -1) + 1,
				ts: timestamp(++tick),
			}
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'Transition',
					startVersion: version,
					endVersion,
					modifications: unchanged
						? []
						: [
								outcome === 'failure'
									? {
											type: 'QueryFailed',
											queryId,
											errorMessage: 'server refused',
											errorData: convexToJson(errorData),
											logLines: [],
											journal: null,
										}
									: { type: 'QueryUpdated', queryId, value, logLines: [], journal: null },
							],
				}),
			})
			version = endVersion
		},
	}
}
function timestamp(n: number) {
	return btoa(String.fromCharCode(n & 255, 0, 0, 0, 0, 0, 0, 0))
}
