import React, { useLayoutEffect, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth, ConvexReactClient, useConvexAuth } from 'convex/react'
import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { KitScope } from '../../src/react/kit-scope'
import { createKit } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
/** Controlled protocol peer; all SDK, provider, query, and persistence lifecycles are real. */
export async function freshOfflineBrowser({
	name,
	offline = false,
	holdConfirmed = false,
	holdToken = false,
}) {
	let online = !offline,
		authenticated = true,
		queryRefused = false,
		tokenResult = true
	let releaseToken
	const tokenGate = new Promise((resolve) => {
		releaseToken = resolve
	})
	let releasePreparation
	const preparationGate = new Promise((resolve) => {
		releasePreparation = resolve
	})
	const raw = indexedDbAdapter({ name })
	const active = new Map(),
		messages = [],
		errors = [],
		frames = []
	let socket,
		version = { querySet: 0, identity: 0, ts: timestamp(0) },
		querySet = 0,
		identity = 0,
		tick = 0,
		value = localStorage.getItem(name + ':server') ?? 'initial',
		scheduled = false,
		tokenRequested = false
	const later = queueMicrotask
	const emit = (data) => socket.onmessage?.({ data: JSON.stringify(data) })
	function transition() {
		if (socket.readyState === 3) return
		const endVersion = { querySet, identity, ts: timestamp(++tick) }
		emit({
			type: 'Transition',
			startVersion: version,
			endVersion,
			modifications: [...active.keys()].map((queryId) =>
				queryRefused
					? {
							type: 'QueryFailed',
							queryId,
							errorMessage: 'server refused',
							errorData: { code: 'UNAUTHENTICATED' },
							logLines: [],
							journal: null,
						}
					: {
							type: 'QueryUpdated',
							queryId,
							value: [{ _id: 'row', name: value }],
							logLines: [],
							journal: null,
						},
			),
		})
		version = endVersion
	}
	function schedule() {
		if (!scheduled) {
			scheduled = true
			later(() => {
				scheduled = false
				transition()
			})
		}
	}
	class Socket {
		readyState = 0
		constructor() {
			socket = this
			if (online) this.open()
		}
		open() {
			if (this.readyState !== 0) return
			later(() => {
				this.readyState = 1
				this.onopen?.()
			})
		}
		send(raw) {
			const message = JSON.parse(raw)
			messages.push(message)
			if (message.type === 'Authenticate') identity = message.baseVersion + 1
			else if (message.type === 'ModifyQuerySet') {
				querySet = message.newVersion
				for (const m of message.modifications)
					if (m.type === 'Add') active.set(m.queryId, m)
					else active.delete(m.queryId)
			} else if (message.type === 'Mutation') {
				value = message.args[0].name
				localStorage.setItem(name + ':server', value)
				localStorage.setItem(
					name + ':sent',
					String(Number(localStorage.getItem(name + ':sent') ?? 0) + 1),
				)
				later(() => {
					emit({
						type: 'MutationResponse',
						requestId: message.requestId,
						success: true,
						result: null,
						ts: timestamp(tick + 1),
						logLines: [],
					})
					transition()
				})
				return
			} else return
			schedule()
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
		}
	}
	const client = new ConvexReactClient('https://provider-load.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const preparations = []
	const prepare = async (scope, { confirmed }) => {
		preparations.push({ scope, confirmed })
		if (confirmed && holdConfirmed) await preparationGate
		await sleep(1)
	}
	const kit = createKit({
		client,
		adapter: raw,
		scope: 'A',
		beforeScope: prepare,
	})
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference('browser:rows'),
		mutations: {
			write: {
				mutation: makeFunctionReference('browser:write'),
				optimistic: (args, tx) =>
					tx.update('row', (row) => {
						row.name = args.name
					}),
			},
		},
	})
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container),
		started = performance.now()
	const fetchAccessToken = async () => {
		tokenRequested = true
		if (holdToken) await tokenGate
		if (!tokenResult) return null
		return `e30.${btoa(JSON.stringify({ iat: 1, exp: 9999999999 }))}.signature`
	}
	const useAuth = () => ({ isLoading: false, isAuthenticated: authenticated, fetchAccessToken })
	class Boundary extends React.Component {
		state = { error: null }
		static getDerivedStateFromError(error) {
			return { error }
		}
		componentDidCatch(error) {
			errors.push(error.message)
		}
		render() {
			return this.state.error
				? React.createElement('div', { 'data-crash': true }, this.state.error.message)
				: this.props.children
		}
	}
	function Screen() {
		const auth = useConvexAuth(),
			local = useLiveQuery({ query: (q) => q.from({ row: rows }).orderBy(({ row }) => row._id) })
		const state = useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
		useLayoutEffect(() => {
			frames.push({
				at: performance.now() - started,
				authenticated: auth.isAuthenticated,
				status: state.status,
				ready: local.isReady,
				count: local.data?.length ?? 0,
				value: local.data?.[0]?.name,
			})
		})
		return React.createElement('main', null, local.data?.[0]?.name ?? 'pending')
	}
	const render = () =>
		root.render(
			React.createElement(
				ConvexProviderWithAuth,
				{ client, useAuth },
				React.createElement(KitScope, {
					kit,
					scope: 'A',
					identity: 'viewer',
					onError: (error) => errors.push(error.message),
				}),
				React.createElement(Boundary, null, React.createElement(Screen)),
			),
		)
	render()
	const tokenDeadline = performance.now() + 2500
	while (!tokenRequested) {
		if (performance.now() > tokenDeadline) throw Error('Provider did not request a token')
		await sleep(1)
	}
	let caller = 'none',
		callerError
	return {
		rows,
		kit,
		raw,
		client,
		errors,
		frames,
		preparations,
		messages,
		snapshot: () => ({
			status: rows.utils.getState().status,
			rows: rows.toArray,
			errors,
			frames,
			preparations,
			messages,
		}),
		async saved() {
			const key = JSON.stringify([1, 'A', 'collection', 'browser:rows', 'rows', null, '', '{}', true])
			const end = performance.now() + 2500
			while (!(await (await raw).read('A', key))) {
				if (performance.now() > end) throw Error('Confirmed warm snapshot was not saved')
				await sleep(1)
			}
		},
		async live() {
			const end = performance.now() + 2500
			while (
				!errors.length &&
				!(rows.utils.getState().status === 'live' && frames.at(-1)?.count === 1)
			) {
				if (performance.now() > end)
					throw Error('load timed out ' + JSON.stringify(this.snapshot()))
				await sleep(1)
			}
			return this.snapshot()
		},
		confirmScope() {
			return kit.setScope('A')
		},
		write(name) {
			caller = 'pending'
			const reply = rows.mutations.write({ name })
			void reply.then(
				() => {
					caller = 'resolved'
				},
				(error) => {
					caller = 'rejected'
					callerError = { message: error.message, code: error.code }
				},
			)
			return reply.stored
		},
		async inspect() {
			const durable = await (await raw).outbox('A', (state) => ({
				stored: state.entries.filter((entry) => !entry.settled),
				outcomes: [...state.entries, ...state.failed].filter((entry) => entry.settled),
				failed: state.failed,
			}))
			return {
				...this.snapshot(),
				caller,
				callerError,
				writes: rows.utils.getWriteState(),
				stored: durable.stored.map((entry) => ({
					id: entry.id,
					delivery: entry.delivery,
				})),
				outcomes: durable.outcomes,
				failed: durable.failed,
				sent: Number(localStorage.getItem(name + ':sent') ?? 0),
			}
		},
		goOnline() {
			online = true
			socket?.open()
		},
		releasePreparation() {
			releasePreparation()
		},
		refuse() {
			authenticated = false
			render()
		},
		refuseQuery() {
			queryRefused = true
		},
		refuseToken() {
			tokenResult = false
			releaseToken()
		},
		async close() {
			root.unmount()
			await sleep(0)
			await kit.close().catch(() => {})
			await (await raw).close()
			await client.close()
			container.remove()
		},
	}
}
