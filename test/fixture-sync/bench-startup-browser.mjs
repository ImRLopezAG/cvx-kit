// Production-bundle startup fixture. Unused declarations are never inspected.
export async function startupBrowser(api, options) {
	const { React, createRoot, ConvexReactClient, ConvexProviderWithAuth, useConvexAuth,
		useQuery, makeFunctionReference, useLiveQuery, createKit, indexedDbAdapter, KitScope } = api
	const { mode, rtt, name } = options
	const trace = globalThis.startupTrace
	const mark = (type, detail = {}) => trace.push({ at: performance.now(), type, ...detail })
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
	const later = (fn, delay = rtt) => delay ? setTimeout(fn, delay) : queueMicrotask(fn)
	const errors = [], frames = []
	const active = new Map()
	const issuedTokens = new Map()
	let socket, scheduled = false, querySet = 0, identity = 0, tick = 0
	const ts = () => btoa(String.fromCharCode(++tick & 255, 0, 0, 0, 0, 0, 0, 0))
	let version = { querySet: 0, identity: 0, ts: 'AAAAAAAAAAA=' }
	function transition() {
		if (socket.readyState === 3) return
		const next = { querySet, identity, ts: ts() }
		const modifications = [...active].map(([queryId, m]) => ({
			type: 'QueryUpdated', queryId,
			value: m.udfPath === 'sales:getSetup' ? { _id: 'setup', name: 'Saved setup' }
				: m.udfPath === 'finance:listAccounts' ? [{ _id: 'account', name: 'Cash' }]
					: { page: [{ notificationId: 'notification', name: 'Hello' }], isDone: true, continueCursor: 'done' },
			logLines: [], journal: null,
		}))
		mark('Transition', { identity, querySet, paths: [...active.values()].map(m => m.udfPath) })
		socket.onmessage?.({ data: JSON.stringify({ type: 'Transition', startVersion: version, endVersion: next, modifications }) })
		version = next
	}
	class Socket {
		readyState = 0
		constructor() {
			socket = this
			mark('SocketCreated')
			later(() => { this.readyState = 1; mark('SocketOpen'); this.onopen?.() }, rtt / 2)
		}
		send(raw) {
			const m = JSON.parse(raw)
			// Never retain bearer tokens in benchmark output.
			const frame = { baseVersion: m.baseVersion, mods: m.modifications?.map(({type, queryId, udfPath}) => ({ type, queryId, path: udfPath })) }
			if (m.type === 'Authenticate') frame.forceRefreshToken = issuedTokens.get(m.value)
			mark(m.type, frame)
			if (m.type === 'Authenticate') identity = m.baseVersion + 1
			else if (m.type === 'ModifyQuerySet') {
				querySet = m.newVersion
				for (const mod of m.modifications) {
					if (mod.type === 'Add') active.set(mod.queryId, mod)
					else active.delete(mod.queryId)
				}
			} else return
			if (!scheduled) {
				scheduled = true
				later(() => { scheduled = false; transition() })
			}
		}
		close() { this.readyState = 3; queueMicrotask(() => this.onclose?.({code:1000, reason:''})) }
	}
	mark('clientStart')
	const client = new ConvexReactClient('https://startup.convex.cloud', {
		webSocketConstructor: Socket, logger: false, unsavedChangesWarning: false,
	})
	mark('clientEnd')
	let raw, kit, sales, opening
	if (createKit) {
		mark('adapterStart')
		raw = indexedDbAdapter({ name }).then(driver => {
			mark('adapterReady')
			return new Proxy(driver, { get(target, key) {
				const method = target[key]
				// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Reflect the known adapter contract to instrument methods while preserving its channel and registry properties.
				if (typeof method !== 'function') return method
				return (...args) => {
					mark('IDB:' + String(key) + ':start')
					const result = method.apply(target, args)
					if (result?.then) return result.then(value => { mark('IDB:' + String(key) + ':end'); return value })
					return result
				}
			} })
		})
		mark('declarationsStart')
		kit = createKit({ client, adapter: raw, scope: null })
		const declare = (id, query, extra = {}) => {
			mark('declareStart', { id })
			const result = kit.collection({ id, query: makeFunctionReference(query), ...extra })
			mark('declareEnd', { id })
			return result
		}
		declare('finance.accounts', 'finance:listAccounts')
		sales = declare('sales.setup', 'sales:getSetup')
		declare('notifications.needs-you', 'notifications:feed', { args: { unreadOnly:true, tier:'needs-you' }, pageSize:20, getKey:r=>r.notificationId })
		declare('notifications.unread', 'notifications:feed', { args:{unreadOnly:true}, pageSize:20, getKey:r=>r.notificationId })
		declare('notifications.newest', 'notifications:feed', { pageSize:20, getKey:r=>r.notificationId })
		mark('declarationsEnd')
	}
	const fetchAccessToken = async ({ forceRefreshToken }) => {
		mark('tokenRequest', { forceRefreshToken })
		// AuthKit-like cached first token and distinct forced-refresh token. This does
		// not call WorkOS or validate JWTs; native SDK auth state transitions are real.
		const token = `e30.${btoa(JSON.stringify({iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600,refresh:forceRefreshToken}))}.signature`
		issuedTokens.set(token,forceRefreshToken)
		return token
	}
	const useAuth = () => ({isLoading:false, isAuthenticated:true, fetchAccessToken})
	const h = React.createElement
	function Screen() {
		const auth = useConvexAuth()
		const local = mode === 'kit' ? useLiveQuery(q => q.from({row:sales})) : null
		const plain = mode === 'kit' ? null : useQuery(makeFunctionReference('sales:getSetup'), {})
		const state = mode === 'kit' ? React.useSyncExternalStore(sales.utils.subscribeState, sales.utils.getState) : null
		const count = mode === 'kit' ? (local.data?.length ?? 0) : plain ? 1 : 0
		React.useLayoutEffect(() => {
			const frame = {at:performance.now(), count, status:state?.status, authenticated:auth.isAuthenticated}
			frames.push(frame)
			mark('mounted', frame)
		})
		return h('main', null, count ? 'Saved setup' : 'pending')
	}
	function Provider() {
		React.useState(() => {
			if (kit) { mark('scopeStart'); opening = kit.setScope('A').then(() => mark('scopeEnd')) }
		})
		return h(ConvexProviderWithAuth, {client,useAuth}, kit ? h(KitScope,{kit,scope:'A',identity:'viewer',onError:e=>errors.push(e.message)}) : null, h(Screen))
	}
	mark('renderStart')
	const root = createRoot(document.getElementById('root'))
	root.render(h(Provider))
	const until = async (check, label) => {
		const deadline = performance.now()+10000
		while (!check()) {
			if (performance.now()>deadline || errors.length) throw Error(label+' '+JSON.stringify({trace,errors,frames}))
			await sleep(1)
		}
	}
	await until(() => frames.some(f=>f.count && (mode!=='kit'||f.status==='live')) && trace.filter(t=>t.type==='Authenticate').length >= 2, 'live and forced auth')
	await opening
	if (mode==='kit') await sales.utils.awaitSync()
	// Allow the second native auth confirmation and any erroneous unused Adds to settle.
	await sleep(Math.max(20, rtt*2))
	const beforeCleanup = trace.length
	root.unmount()
	await sleep(0)
	await kit?.close()
	if (raw) await (await raw).close()
	await client.close()
	return {trace,frames,errors,beforeCleanup}
}
