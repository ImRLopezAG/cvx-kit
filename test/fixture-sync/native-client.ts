/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-chained-type-assertions, typescript/no-this-alias -- The inert wire intentionally erases the WebSocket constructor while retaining real SDK query state. */
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'

/** Real SDK state machine with only WebSocket delivery controlled. */
export function nativeClient(kind: 'simple' | 'react') {
	let socket!: Socket
	type Add = {
		type: string
		queryId: number
		args: {
			paginationOpts?: { id?: number; cursor: string | null; numItems: number; endCursor?: string }
		}[]
	}
	type Message = { type: string; newVersion: number; modifications: Add[] }
	class Socket {
		onopen?: () => void
		onmessage?: (event: { data: string }) => void
		onclose?: () => void
		readyState = 1
		sent: Message[] = []
		constructor() {
			socket = this
		}
		send(value: string) {
			this.sent.push(JSON.parse(value))
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.())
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
		open: () => socket?.onopen?.(),
		adds: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications)
				.filter((m) => m.type === 'Add'),
		removes: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications)
				.filter((m) => m.type === 'Remove'),
		transition(queryId: number, outcome: 'failure' | 'success', value: unknown = []) {
			const endVersion = {
				querySet: socket.sent.filter((m) => m.type === 'ModifyQuerySet').at(-1)!.newVersion,
				identity: 0,
				ts: timestamp(++tick),
			}
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'Transition',
					startVersion: version,
					endVersion,
					modifications: [
						outcome === 'failure'
							? {
									type: 'QueryFailed',
									queryId,
									errorMessage: 'server refused',
									errorData: { code: 'FORBIDDEN' },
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
	return Buffer.from([n, 0, 0, 0, 0, 0, 0, 0]).toString('base64')
}
