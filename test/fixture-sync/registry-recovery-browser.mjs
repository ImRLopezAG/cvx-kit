import { createLiveQueryCollection } from '@tanstack/db'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth, ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { KitScope } from '../../src/react/kit-scope'
import { createKit, openedScopeRegistry } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const pause = () => new Promise((resolve) => setTimeout(resolve, 5))
async function until(check, label) {
	const deadline = performance.now() + 2500
	while (!check()) {
		if (performance.now() > deadline) throw Error(label instanceof Function ? label() : label)
		await pause()
	}
}

/** Real React/auth/SDK state machines; only the socket's server responses are inert. */
export async function registryRecoveryBrowser({ name, serverLedger, initialRetired = false }) {
	const raw = await indexedDbAdapter({ name })
	if (initialRetired === true) {
		const previous = openedScopeRegistry({ adapter: raw, deployment: 'test' })
		await previous.activate('A')
		await previous.purgeOtherScopes({ keep: 'B' })
		previous.close()
	}
	const registry = openedScopeRegistry({ adapter: raw, deployment: 'test' })
	if (initialRetired && !(await raw.pending('A')).includes(null))
		throw Error('expected a durable retirement before this document opens')
	if (!initialRetired) await registry.activate('A')
	const messages = [],
		errors = [],
		preparations = []
	const beforeActivation = []
	let activated = !initialRetired
	const active = new Map()
	let socket,
		scheduled = false,
		tick = 0
	const ts = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
	let version = { querySet: 0, identity: 0, ts: ts(0) }
	let querySet = 0,
		identity = 0
	function emit(value) {
		socket.onmessage?.({ data: JSON.stringify(value) })
	}
	function transition() {
		const endVersion = { querySet, identity, ts: ts(++tick) }
		emit({
			type: 'Transition',
			startVersion: version,
			endVersion,
			modifications: [...active.keys()].map((queryId) => ({
				type: 'QueryUpdated',
				queryId,
				value: [{ _id: 'live' }],
				logLines: [],
				journal: null,
			})),
		})
		version = endVersion
	}
	class Socket {
		readyState = 1
		constructor() {
			socket = this
		}
		send(value) {
			const message = JSON.parse(value)
			messages.push(message)
			if (message.type === 'ModifyQuerySet') {
				querySet = message.newVersion
				for (const change of message.modifications) {
					if (change.type === 'Add') active.set(change.queryId, change)
					else active.delete(change.queryId)
				}
			} else if (message.type === 'Authenticate') identity = message.baseVersion + 1
			else if (message.type === 'Mutation') {
				queueMicrotask(() => {
					emit({
						type: 'MutationResponse',
						requestId: message.requestId,
						success: true,
						result: null,
						ts: ts(tick + 1),
						logLines: [],
					})
					transition()
				})
			} else return
			if (!scheduled) {
				scheduled = true
				setTimeout(() => {
					scheduled = false
					transition()
				}, 0)
			}
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
		}
	}
	const client = new ConvexReactClient('https://recovery.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const kit = createKit({
		client,
		adapter: registry.adapter,
		scope: 'A',
		serverLedger,
		beforeScope: async (scope, { confirmed }) => {
			preparations.push({ scope, confirmed })
			await pause()
			if (confirmed) {
				await registry.purgeOtherScopes({ keep: scope })
				await registry.activate(scope)
				activated = true
			}
		},
	})
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference('recovery:rows'),
		mutations: { write: makeFunctionReference('recovery:write') },
	})
	const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
	const captureRetired = () => {
		if (!activated) beforeActivation.push({ rows: rows.size, dependent: dependent.size, canDeliver: rows.utils.getWriteState().canDeliver })
	}
	const retirementObservation = rows.subscribeChanges(captureRetired)
	captureRetired()
	const dependentSubscription = dependent.subscribeChanges(() => {})
	void dependent.preload().catch(() => {})
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container)
	let tokenRequested = false
	const fetchAccessToken = async () => {
		tokenRequested = true
		return `e30.${btoa(JSON.stringify({ iat: 1, exp: 9999999999 }))}.signature`
	}
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	const retryButton = document.createElement('button')
	retryButton.textContent = 'Retry sync scope'
	retryButton.hidden = true
	document.body.append(retryButton)
	let retryResult
	retryButton.onclick = () => {
		retryResult = kit.setScope('A')
		void retryResult.catch(() => {})
	}
	const handlers = [0, 0]
	const render = (index) =>
		root.render(
			createElement(
				ConvexProviderWithAuth,
				{ client, useAuth },
				createElement(KitScope, {
					kit,
					scope: 'A',
					identity: 'viewer',
					onError: (cause) => {
						retryButton.hidden = false
						errors.push(cause.message)
						handlers[index]++
					},
				}),
			),
		)
	render(0)
	void rows.preload().catch(() => {})
	// Let the real provider install auth before simulating the first socket open.
	await until(() => tokenRequested, 'provider did not request a token')
	await pause()
	socket.onopen?.()
	return {
		raw,
		registry,
		kit,
		rows,
		dependent,
		errors,
		preparations,
		beforeActivation,
		messages,
		handlers,
		async replaceErrorHandler() {
			render(1)
			await pause()
		},
		async live() {
			await until(
				() => rows.utils.getState().status === 'live' && rows.has('live') && dependent.has('live'),
				() =>
					`expected populated live collection: ${JSON.stringify({ state: rows.utils.getState(), own: rows.toArray, dependent: dependent.toArray, errors, preparations, messages, sdkState: client.connectionState(), cached: client.watchQuery(makeFunctionReference('recovery:rows'), {}).localQueryResult() })}`,
			)
			await rows.utils.awaitSync()
		},
		async retry() {
			if (retryButton.hidden) throw Error('onError did not offer the retry action')
			retryButton.click()
			await retryResult
		},
		async write() {
			let timer
			const deadline = new Promise((_, reject) => {
				timer = setTimeout(() => reject(Error('write did not settle')), 2500)
			})
			try {
				await Promise.race([rows.mutations.write({ value: 'fresh' }), deadline])
			} finally {
				clearTimeout(timer)
			}
		},
		async close() {
			root.unmount()
			dependentSubscription.unsubscribe()
			retirementObservation.unsubscribe()
			await dependent.cleanup()
			await pause()
			await kit.close().catch(() => {})
			registry.close()
			await raw.close()
			await client.close()
			container.remove()
			retryButton.remove()
		},
	}
}
