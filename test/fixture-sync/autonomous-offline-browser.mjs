import React, { useLayoutEffect, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth, ConvexReactClient, useConvexAuth } from 'convex/react'
import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { KitScope } from '../../src/react/kit-scope'
import { createKit, openedScopeRegistry } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
/** Controlled protocol peer; all SDK, provider, query, and persistence lifecycles are real. */
export async function autonomousOfflineBrowser({
	name,
	offline = false,
	holdConfirmed = false,
	holdToken = false,
	beforeDelay = 0,
	registry: useRegistry = false,
	retrySockets = false,
	protocolDelay = 0,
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
	const startedAt = performance.now()
	const events = []
	const event = (type, detail = {}) =>
		events.push({ at: performance.now() - startedAt, type, ...detail })
	const raw = indexedDbAdapter({ name })
	const registry = useRegistry
		? openedScopeRegistry({ adapter: raw, deployment: 'autonomous-browser' })
		: null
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
	const later = (fn) => (protocolDelay ? setTimeout(fn, protocolDelay) : queueMicrotask(fn))
	const emit = (data) => socket.onmessage?.({ data: JSON.stringify(data) })
	let holdProtocol = false
	function transition(empty = false) {
		if (socket.readyState === 3 || holdProtocol) return
		const endVersion = { querySet, identity, ts: timestamp(++tick) }
		emit({
			type: 'Transition',
			startVersion: version,
			endVersion,
			modifications: (empty ? [] : [...active.keys()]).map((queryId) =>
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
			event('socket-attempt', { online })
			if (online) this.open()
			else if (retrySockets)
				setTimeout(() => {
					if (this.readyState !== 0) return
					this.readyState = 3
					event('socket-refused')
					this.onclose?.({ code: 1006, reason: 'controlled refusal' })
				}, 1)
		}
		open() {
			if (this.readyState !== 0) return
			later(() => {
				this.readyState = 1
				event('socket-open')
				this.onopen?.()
			})
		}
		send(raw) {
			const message = JSON.parse(raw)
			messages.push(message)
			event('send', { message: message.type })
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
		preparations.push({ scope, confirmed, at: performance.now() - startedAt })
		event('prepare-start', { confirmed })
		if (confirmed && holdConfirmed) await preparationGate
		await sleep(beforeDelay)
		if (registry && confirmed) {
			await registry.purgeOtherScopes({ keep: scope })
			await registry.activate(scope)
		}
		event('prepare-end', { confirmed })
	}
	const kit = createKit({
		client,
		adapter: registry?.adapter ?? raw,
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
		registry,
		events,
		kit,
		raw,
		client,
		errors,
		frames,
		preparations,
		messages,
		snapshot: () => ({
			events,
			status: rows.utils.getState().status,
			rows: rows.toArray,
			errors,
			frames,
			preparations,
			messages,
		}),
		async saved() {
			const key = JSON.stringify([
				1,
				'A',
				'collection',
				'browser:rows',
				'rows',
				null,
				'',
				'{}',
				true,
			])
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
		write(name) {
			caller = 'pending'
			void rows.mutations.write({ name }).then(
				() => {
					caller = 'resolved'
				},
				(error) => {
					caller = 'rejected'
					callerError = { message: error.message, code: error.code }
				},
			)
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
			event('network-allowed')
			if (!retrySockets) socket?.open()
		},
		async refreshDuringPreparation() {
			holdProtocol = true
			const previous = messages.filter((m) => m.type === 'Authenticate').length
			event('refresh-requested')
			client.setAuth(
				async () => `e30.${btoa(JSON.stringify({ iat: 2, exp: 9999999999 }))}.refreshed`,
			)
			const deadline = performance.now() + 2500
			while (messages.filter((m) => m.type === 'Authenticate').length === previous) {
				if (performance.now() > deadline) throw Error('Refresh token was not applied')
				await sleep(1)
			}
			releasePreparation()
			while (!events.some((e) => e.type === 'prepare-end' && e.confirmed)) {
				if (performance.now() > deadline) throw Error('Confirmed preparation did not finish')
				await sleep(1)
			}
			await sleep(0)
			await sleep(0)
			// IndexedDB preparation spans tasks beyond the in-memory fixture's two ticks.
			// Let those transactions settle while the refreshed identity is unconfirmed.
			await sleep(50)
			holdProtocol = false
			event('refresh-empty-transition')
			transition(true)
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
			registry?.close()
			await (await raw).close()
			await client.close()
			container.remove()
		},
	}
}
