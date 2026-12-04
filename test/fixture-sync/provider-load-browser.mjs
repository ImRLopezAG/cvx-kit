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
export async function providerLoadBrowser({ name, delay = 0, before = 'none', peer = false }) {
	const raw = indexedDbAdapter({ name })
	const registry =
		before === 'registry' ? openedScopeRegistry({ adapter: raw, deployment: 'browser-load' }) : null
	const channel = peer ? new BroadcastChannel(name + '-server') : null
	const active = new Map(),
		messages = [],
		errors = [],
		frames = []
	let socket,
		version = { querySet: 0, identity: 0, ts: timestamp(0) },
		querySet = 0,
		identity = 0,
		tick = 0,
		value = 'initial',
		scheduled = false,
		tokenRequested = false
	const later = (fn) => (delay === 0 ? queueMicrotask(fn) : setTimeout(fn, delay))
	const emit = (data) => socket.onmessage?.({ data: JSON.stringify(data) })
	function transition() {
		if (socket.readyState === 3) return
		const endVersion = { querySet, identity, ts: timestamp(++tick) }
		emit({
			type: 'Transition',
			startVersion: version,
			endVersion,
			modifications: [...active.keys()].map((queryId) => ({
				type: 'QueryUpdated',
				queryId,
				value: [{ _id: 'row', name: value }],
				logLines: [],
				journal: null,
			})),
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
	if (channel)
		channel.onmessage = (event) => {
			value = event.data
			schedule()
		}
	class Socket {
		readyState = 0
		constructor() {
			socket = this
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
				channel?.postMessage(value)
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
	const prepare =
		before === 'sync'
			? (scope, { confirmed }) => {
					preparations.push({ scope, confirmed })
				}
			: async (scope, { confirmed }) => {
					preparations.push({ scope, confirmed })
					if (before === 'async') await sleep(1)
					if (registry && confirmed) {
						await registry.purgeOtherScopes({ keep: scope })
						await registry.activate(scope)
					}
				}
	const kit = createKit({
		client,
		adapter: registry?.adapter ?? raw,
		scope: 'A',
		beforeScope: before === 'none' ? undefined : prepare,
	})
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference('browser:rows'),
		mutations: { write: makeFunctionReference('browser:write') },
	})
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container),
		started = performance.now()
	const fetchAccessToken = async () => {
		tokenRequested = true
		return `e30.${btoa(JSON.stringify({ iat: 1, exp: 9999999999 }))}.signature`
	}
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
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
	const tokenDeadline = performance.now() + 2500
	while (!tokenRequested) {
		if (performance.now() > tokenDeadline) throw Error('Provider did not request a token')
		await sleep(1)
	}
	return {
		rows,
		kit,
		registry,
		raw,
		client,
		errors,
		frames,
		preparations,
		messages,
		snapshot: () => ({
			status: rows.utils.getState().status,
			error: String(rows.utils.getState().error),
			persistenceError: String(rows.utils.getState().persistenceError),
			platformOnline: navigator.onLine,
			connection: client.connectionState(),
			rows: rows.toArray,
			errors,
			frames,
			preparations,
			messages,
			cached: client.watchQuery(makeFunctionReference('browser:rows'), {}).localQueryResult(),
		}),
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
		write: (name) => rows.mutations.write({ name }),
		async close() {
			root.unmount()
			await sleep(0)
			await kit.close().catch(() => {})
			registry?.close()
			await (await raw).close()
			await client.close()
			channel?.close()
			container.remove()
		},
	}
}
