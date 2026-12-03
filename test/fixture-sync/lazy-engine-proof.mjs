// Browser and Node proofs use the public synchronous declarations unchanged.
export async function failedEngineBrowser({ React, createRoot, ConvexProviderWithAuth, createKit, KitScope, makeFunctionReference }) {
	const errors = [], states = [], unhandled = []
	globalThis.lazyProof = { errors, states, unhandled }
	const failed = event => unhandled.push(String(event.reason))
	addEventListener('unhandledrejection', failed)
	const client = {
		onUpdate() { throw Error('Failed engine must never subscribe') },
		mutation() { throw Error('Failed engine must never mutate') },
		setAuth(_fetch, changed) { queueMicrotask(() => changed(true)) },
		clearAuth() {},
	}
	const kit = createKit({ client, scope: null })
	const rows = kit.collection({ id: 'failed-engine', query: makeFunctionReference('lazy:rows') })
	const fetchAccessToken = async () => 'synthetic-proof-token'
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	function Screen() {
		const state = React.useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
		React.useLayoutEffect(() => { states.push({ status: state.status, error: state.error?.message }) }, [state])
		React.useEffect(() => { void rows.preload().catch(error => { globalThis.lazyProof.preloadError = error.message }) }, [])
		return React.createElement('main', null, state.status)
	}
	const root = createRoot(document.getElementById('root'))
	root.render(React.createElement(ConvexProviderWithAuth, { client, useAuth },
		React.createElement(KitScope, { kit, scope: 'proof', identity: 'viewer', onError: error => errors.push(String(error?.message ?? error)) }),
		React.createElement(Screen)))
	globalThis.lazyProof.state = () => rows.utils.getState()
	globalThis.lazyProof.close = async () => {
		root.unmount()
		await kit.close()
		await new Promise(resolve => setTimeout(resolve, 0))
		removeEventListener('unhandledrejection', failed)
	}
}

export async function ssrDeferral({ createKit, makeFunctionReference }) {
	const assert = (condition, message) => { if (!condition) throw Error(message) }
	const evaluations = () => globalThis.lazyEngineEvaluations ?? 0
	const imported = evaluations()
	assert(imported === 0, 'SSR import evaluated engine')
	const client = {
		onUpdate(_query, _args, receive) { queueMicrotask(() => receive([{ _id: 'one' }])); return () => {} },
		mutation: async () => null,
	}
	const kit = createKit({ client, scope: 'ssr-proof', auth: false })
	const rows = kit.collection({ id: 'ssr', query: makeFunctionReference('lazy:rows') })
	const declared = evaluations()
	assert(declared === 0, 'SSR createKit/declaration evaluated engine')
	await new Promise(resolve => setImmediate(resolve))
	await new Promise(resolve => setImmediate(resolve))
	assert(evaluations() === 0, 'SSR unused declarations eagerly imported engine')
	try {
		await rows.preload()
		await rows.utils.awaitSync()
		assert(evaluations() === 1, 'SSR collection use did not evaluate engine exactly once')
		assert(rows.toArray.length === 1, 'SSR collection use did not deliver rows')
		return { imported, declared, used: evaluations(), count: rows.toArray.length }
	} finally { await kit.close() }
}
