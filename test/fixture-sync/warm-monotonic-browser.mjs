import React from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexClient } from 'convex/browser'
import { ConvexProviderWithAuth, ConvexReactClient, useConvexAuth, useQuery } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createLiveQueryCollection } from '@tanstack/db'
import { useLiveQuery } from '@tanstack/react-db'
import { KitScope } from '../../src/react/kit-scope'
import { createKit, openedScopeRegistry } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))

/** A real SDK/provider/IndexedDB document; the controlled peer holds warm query answers. */
export async function warmMonotonicBrowser({ name, sdk, resultKind, registered, tokenDelay, queryDelay, seed, startup = 'generic' }) {
	const trace = [], frames = [], errors = []
	const started = performance.now()
	const mark = (event, detail = {}) => trace.push({ event, at: performance.now() - started, ...detail })
	const accord = startup === 'accord'
	const deployment = 'https://phase23.convex.cloud'
	const viewerRef = makeFunctionReference('tasks:viewer')
	const viewerAnswer = { userId: 'viewerA', permissions: ['read'], departments: [] }
	// Match Accord's grant-bearing scope; token identity below excludes grants.
	const viewerScope = (viewer) => deployment + '|' + JSON.stringify([
		'viewerA', 'member', [...viewer.permissions].sort(), [...viewer.departments].sort(),
	])
	const sessionScope = accord ? viewerScope(viewerAnswer) : 'A'
	mark('adapter:opening', { startup, syntheticPeer: true })
	const raw = accord ? indexedDbAdapter({ name }) : await indexedDbAdapter({ name })
	const registry = registered ? openedScopeRegistry({ adapter: raw, deployment }) : null
	let socket, scheduled = false, queriesReleased = seed, tick = 0, querySet = 0, identity = 0
	let version = { querySet: 0, identity: 0, ts: timestamp(0) }
	const active = new Map()
	const expectedCount = resultKind === 'page' ? 2 : 1
	const answer = (mod) => {
		if (mod.udfPath === 'tasks:viewer') return viewerAnswer
		const second = mod.args[0]?.paginationOpts?.cursor === 'next'
		const row = { _id: second ? 'row-2' : 'row-1', name: seed ? 'saved' : 'current' }
		if (resultKind === 'object') return row
		if (resultKind === 'page') return { page: [row], continueCursor: second ? '' : 'next', isDone: second }
		return [row]
	}
	function transition() {
		if (socket.readyState !== 1) return
		const endVersion = { querySet, identity, ts: timestamp(++tick) }
		// Viewer/auth confirmation must progress while the warm notes gate is closed.
		const modifications = [...active].filter(([, mod]) => queriesReleased || mod.udfPath === 'tasks:viewer').map(([queryId, mod]) => ({
			type: 'QueryUpdated', queryId, value: answer(mod), logLines: [], journal: null,
		}))
		mark('peer:transition', { identity, querySet, queryIds: modifications.map((m) => m.queryId), paths: [...active.values()].filter((mod) => queriesReleased || mod.udfPath === 'tasks:viewer').map((mod) => mod.udfPath), notesHeld: !queriesReleased })
		socket.onmessage?.({ data: JSON.stringify({ type: 'Transition', startVersion: version, endVersion, modifications }) })
		version = endVersion
	}
	function schedule() {
		if (scheduled) return
		scheduled = true
		const run = () => { scheduled = false; transition() }
		if (queryDelay === 0) queueMicrotask(run)
		else setTimeout(run, queryDelay)
	}
	class Socket {
		readyState = 0
		constructor() {
			socket = this
			queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
		}
		send(rawMessage) {
			const message = JSON.parse(rawMessage)
			// Tokens are deliberately excluded from the evidence.
			mark('peer:send', { type: message.type, modifications: message.modifications })
			if (message.type === 'Authenticate') identity = message.baseVersion + 1
			else if (message.type === 'ModifyQuerySet') {
				querySet = message.newVersion
				for (const mod of message.modifications)
					if (mod.type === 'Add') active.set(mod.queryId, mod)
					else active.delete(mod.queryId)
			} else return
			schedule()
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
		}
	}
	const SDK = sdk === 'simple' ? ConvexClient : ConvexReactClient
	const client = new SDK(deployment, {
		expectAuth: accord,
		webSocketConstructor: Socket, logger: false, unsavedChangesWarning: false,
	})
	const kit = createKit({
		client, adapter: registry?.adapter ?? raw, scope: null, serverLedger: accord,
		beforeScope: async (scope, { confirmed }) => {
			mark('beforeScope:start', { scope, confirmed })
			if (registry && confirmed) {
				const receipt = await registry.purgeOtherScopes({ keep: scope })
				mark('registry:purged', { scope, receipt })
				if (receipt.superseded.length) throw Error('Unexpected superseded scope')
				await registry.activate(scope)
				mark('registry:activated', { scope })
			}
			mark('beforeScope:end', { scope, confirmed })
		},
	})
	mark('kit:created', { expectAuth: accord, serverLedger: accord, promiseAdapter: accord })
	// This kit is supplied by router context and survives shell key replacement.
	const RouterContext = React.createContext(kit)
	let rows, dependent, getState, stopState, stopRows, stopDependent
	let lastRendered = [], shell = 0, opening
	const declaration = accord
		? { id: 'notes:recordA', query: makeFunctionReference('notes:list'), args: { recordId: 'recordA' } }
		: { id: 'rows', query: makeFunctionReference('phase23:' + resultKind) }
	if (resultKind === 'page') declaration.pageSize = 1
	const ids = (collection) => collection?.toArray.map((row) => row._id) ?? []
	const record = (event, state = getState()) => mark(event, {
		shell, status: state.status, source: ids(rows), dependent: ids(dependent), rendered: [...lastRendered],
		sourceNames: rows.toArray.map((row) => row.name),
		dependentNames: dependent?.toArray.map((row) => row.name) ?? [],
	})
	function declareRows() {
		if (rows) return
		mark('notes:collectionCreated', { shell })
		rows = kit.collection(declaration)
		getState = rows.utils.getState
		const subscribeState = rows.utils.subscribeState
		// Observe each public read and each subscriber invocation, including React's reads.
		rows.utils.getState = () => { const state = getState(); record('getState', state); return state }
		rows.utils.subscribeState = (listener) => {
			record('subscribeState:subscribe')
			const stop = subscribeState(() => { record('subscribeState:notification'); listener() })
			return () => { record('subscribeState:unsubscribe'); stop() }
		}
		stopState = rows.utils.subscribeState(() => {})
		stopRows = rows.subscribeChanges(() => record('source:notification'))
		dependent = createLiveQueryCollection((q) => q.from({ row: rows }).orderBy(({ row }) => row._id))
		stopDependent = dependent.subscribeChanges(() => record('dependent:notification'))
	}
	if (!accord) declareRows()
	const fetchAccessToken = async () => {
		mark('token:requested')
		if (tokenDelay === 0) await Promise.resolve()
		else await pause(tokenDelay)
		mark('token:resolved')
		return `e30.${btoa(JSON.stringify({ iat: 1, exp: 9999999999 }))}.signature`
	}
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	const h = React.createElement
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container)
	class Boundary extends React.Component {
		state = { error: null }
		static getDerivedStateFromError(error) { return { error } }
		componentDidCatch(error) { errors.push(String(error)) }
		render() { return this.state.error ? h('main', null, 'crashed') : this.props.children }
	}
	function Shell() {
		const routerKit = React.useContext(RouterContext)
		React.useState(() => {
			mark('first-render:setScope', { shell })
			opening = routerKit.setScope(sessionScope)
			void opening.catch((error) => errors.push(String(error)))
			return null
		})
		return h(React.Fragment, null,
			accord ? h(ViewerScope) : h(KitScope, { kit: routerKit, scope: sessionScope, identity: 'phase23|viewerA', onError: (error) => errors.push(String(error)) }),
			h(RenderedNotes))
	}
	// ConvexClient has no React watchQuery hook; bridge its native onUpdate only.
	// The React SDK path uses the plain Convex useQuery, outside kit collections.
	let simpleViewer
	const viewerListeners = new Set()
	const subscribeViewer = (listener) => {
		viewerListeners.add(listener)
		const off = client.onUpdate(viewerRef, {}, (value) => {
			simpleViewer = value
			for (const notify of viewerListeners) notify()
		}, (error) => errors.push(String(error)))
		return () => { viewerListeners.delete(listener); off() }
	}
	const readViewer = () => simpleViewer
	function SimpleViewerScope() {
		const viewer = React.useSyncExternalStore(subscribeViewer, readViewer)
		return h(ConfirmedScope, { viewer })
	}
	function ReactViewerScope() {
		const viewer = useQuery(viewerRef, {})
		return h(ConfirmedScope, { viewer })
	}
	function ViewerScope() {
		return h(sdk === 'react' ? ReactViewerScope : SimpleViewerScope)
	}
	function ConfirmedScope({ viewer }) {
		const scope = viewer ? viewerScope(viewer) : sessionScope
		React.useLayoutEffect(() => { mark('viewer:commit', { confirmed: !!viewer, scope }) })
		return h(KitScope, { kit, scope, identity: deployment + '|viewerA', onError: (error) => errors.push(String(error)) })
	}
	function RenderedNotes() {
		React.useMemo(() => { declareRows(); return rows }, [])
		return h(Screen)
	}
	function Screen() {
		const local = useLiveQuery((q) => q.from({ row: dependent }))
		const auth = useConvexAuth()
		const state = React.useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
		React.useLayoutEffect(() => {
			lastRendered = (local.data ?? []).map((row) => row._id)
			const frame = { shell, status: state.status, source: ids(rows), dependent: ids(dependent), rendered: [...lastRendered], renderedNames: (local.data ?? []).map((row) => row.name), authenticated: auth.isAuthenticated, text: container.textContent }
			frames.push(frame)
			mark('render:commit', frame)
		})
		return h('main', null, (local.data ?? []).map((row) => row._id + ':' + row.name).join(','))
	}
	const render = () => root.render(h(ConvexProviderWithAuth, { client, useAuth },
		h(RouterContext.Provider, { value: kit }, h(Boundary, null, h(Shell, { key: shell })))))
	const snapshot = () => ({ startup, syntheticPeer: true, viewerIntegration: !accord ? 'constant identity' : sdk === 'react' ? 'plain convex/react useQuery (Accord uses React Query bridge)' : 'ConvexClient onUpdate with useSyncExternalStore bridge', trace: [...trace], frames: [...frames], errors: [...errors], source: ids(rows), dependent: ids(dependent), sourceNames: rows?.toArray.map((row) => row.name) ?? [], dependentNames: dependent?.toArray.map((row) => row.name) ?? [], status: getState?.().status })
	const until = async (check, label) => {
		const deadline = performance.now() + 5000
		while (!check()) {
			if (errors.length || performance.now() > deadline) throw Error(label + ' ' + JSON.stringify(snapshot()))
			await pause(1)
		}
	}
	render()
	return {
		snapshot,
		async run() {
			if (!seed) {
				await until(() => trace.some((entry) => entry.status === 'historical' && entry.source?.length === expectedCount)
					&& frames.at(-1)?.rendered.length === expectedCount, 'warm historical rows not rendered')
				if (accord) await until(() => trace.some((entry) => entry.event === 'viewer:commit' && entry.confirmed), 'viewer query blocked behind warm notes gate')
				record('historical:checkpoint')
				shell++
				mark('shell:replace', { shell })
				render()
				await until(() => frames.some((frame) => frame.shell === shell && frame.rendered.length === expectedCount), 'replacement shell did not retain rows')
				queriesReleased = true
				mark('queries:released')
				schedule()
			}
			await until(() => getState?.().status === 'live' && rows.size >= 1, 'first live result missing')
			if (seed && resultKind === 'page') {
				await opening
				await until(() => rows.utils.getWriteState().canDeliver, 'seed scope did not finish confirmed preparation')
				await rows.loadMore()
			}
			await until(() => rows.size === expectedCount && frames.at(-1)?.rendered.length === expectedCount && getState().status === 'live', 'complete live range missing')
			if (seed) await rows.utils.awaitSync()
			await opening
			// Observe trailing provider effects without refresh/resume/retry assistance.
			await pause(Math.max(tokenDelay, queryDelay) * 2 + 20)
			record('live:checkpoint')
			const persisted = seed ? (await (await raw).entries(sessionScope)).length : undefined
			return { ...snapshot(), persisted, expectedCount }
		},
		async close() {
			// Evidence ends before intentional teardown fences the scope.
			root.unmount()
			stopState?.(); stopRows?.unsubscribe(); stopDependent?.unsubscribe()
			await dependent?.cleanup()
			await kit.close()
			registry?.close()
			await (await raw).close()
			await client.close()
			container.remove()
		},
	}
}
