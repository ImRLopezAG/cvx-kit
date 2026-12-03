import React, { useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, openedScopeRegistry } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export async function deliveryPredictionBrowser({
	name,
	standalone = false,
	registry = false,
	serverLedger = false,
}) {
	const raw = await indexedDbAdapter({ name })
	let blocked = false,
		releaseStorage,
		storageGate,
		storageCalls = 0,
		blockedStorageCalls = 0
	function gateAdapter(storage) {
		return new Proxy(storage, {
			get(target, key) {
				if (key === 'outbox')
					return async (...args) => {
						storageCalls++
						if (blocked) {
							blockedStorageCalls++
							await storageGate
						}
						return target.outbox(...args)
					}
				if (key === 'withScopeEpoch' && target.withScopeEpoch)
					return (...args) => gateAdapter(target.withScopeEpoch(...args))
				const value = target[key]
				// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Preserve opaque adapter method receivers through the test gate.
				return typeof value === 'function' ? value.bind(target) : value
			},
		})
	}
	// Wrap below the registry so its WeakMap-based session binding stays intact.
	const gatedRaw = gateAdapter(raw)
	const scopes = registry
		? openedScopeRegistry({ adapter: gatedRaw, deployment: 'bench' })
		: undefined
	if (scopes) await scopes.activate('A')
	const adapter = scopes?.adapter ?? gatedRaw
	let online = true
	const observers = new Set(),
		connections = new Set()
	let server = JSON.parse(localStorage.getItem(name + ':server') ?? '[]')
	const client = {
		onUpdate(_ref, _args, receive) {
			observers.add(receive)
			queueMicrotask(() => receive(server))
			return () => observers.delete(receive)
		},
		query: async () => server,
		connectionState: () => ({ isWebSocketConnected: online }),
		subscribeToConnectionState(listener) {
			connections.add(listener)
			return () => connections.delete(listener)
		},
		async mutation(_ref, args) {
			const row = { _id: args.id, name: args.name }
			server = [...server, row]
			localStorage.setItem(name + ':server', JSON.stringify(server))
			localStorage.setItem(
				name + ':sent',
				String(Number(localStorage.getItem(name + ':sent') ?? 0) + 1),
			)
			queueMicrotask(() => {
				for (const receive of observers) receive(server)
			})
			return args.id
		},
	}
	const options = { client, adapter, scope: 'A', serverLedger }
	const definition = {
		id: 'rows',
		query: makeFunctionReference('prediction:rows'),
		mutations: {
			insert: {
				mutation: makeFunctionReference('prediction:insert'),
				optimistic: (args, tx) => tx.insert({ _id: args.id, name: args.name }),
			},
		},
	}
	const kit = standalone ? undefined : createKit(options)
	const rows = kit ? kit.collection(definition) : kitCollection({ ...options, ...definition })
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container)
	const visible = new Map()
	let mounted = false
	function Screen() {
		const result = useLiveQuery((q) => q.from({ row: rows }))
		useLayoutEffect(() => {
			mounted = result.isReady
			for (const row of result.data ?? [])
				if (!visible.has(row.name)) visible.set(row.name, performance.now())
		})
		return React.createElement('div', null, (result.data ?? []).map((row) => row.name).join(','))
	}
	root.render(React.createElement(Screen))
	async function until(test, label) {
		const end = performance.now() + 5000
		while (!test()) {
			if (performance.now() > end) throw Error(label)
			await sleep(1)
		}
	}
	await until(() => mounted && rows.utils.getState().status === 'live', 'mounted live query')
	const callers = []
	return {
		rows,
		callerStates: () => callers,
		async sample(index, gate = false) {
			const id = 'insert-' + index,
				start = performance.now(),
				beforeStorage = storageCalls,
				beforeBlocked = blockedStorageCalls,
				beforeSent = Number(localStorage.getItem(name + ':sent') ?? 0)
			if (gate) {
				blocked = true
				storageGate = new Promise((resolve) => {
					releaseStorage = resolve
				})
			}
			const caller = { status: 'pending' }
			callers.push(caller)
			void rows.mutations.insert({ id, name: id }).then(
				() => {
					caller.status = 'resolved'
				},
				(error) => {
					caller.status = 'rejected'
					caller.code = error.code
				},
			)
			const synchronous = rows.toArray.some((row) => row.name === id)
			await Promise.resolve()
			const microtask = rows.toArray.some((row) => row.name === id)
			try {
				await until(() => visible.has(id), 'prediction not visible while persistence is blocked')
				if (gate) {
					await until(() => blockedStorageCalls > beforeBlocked, 'storage gate was never reached')
					const stored = await raw.outbox('A', (state) => state.entries)
					if (stored.some((entry) => JSON.parse(entry.args).id === id))
						throw Error('Prediction admission bypassed storage gate')
					if (
						caller.status !== 'pending' ||
						Number(localStorage.getItem(name + ':sent') ?? 0) !== beforeSent
					)
						throw Error('Mutation reached server before storage gate release')
				}
				return {
					milliseconds: visible.get(id) - start,
					synchronous,
					microtask,
					storageCalls: storageCalls - beforeStorage,
					blockedStorageCalls: blockedStorageCalls - beforeBlocked,
				}
			} finally {
				blocked = false
				releaseStorage?.()
				releaseStorage = undefined
			}
		},
		offline() {
			online = false
			for (const listener of connections) listener()
		},
		async inspect() {
			return {
				callers,
				writes: rows.utils.getWriteState(),
				stored: await raw.outbox('A', (state) => state.entries),
				sent: Number(localStorage.getItem(name + ':sent') ?? 0),
				rows: rows.toArray,
			}
		},
		async close() {
			await (kit ? kit.close() : rows.utils.close())
			root.unmount()
			scopes?.close()
			await raw.close()
			container.remove()
		},
		async settle() {
			await until(() => callers.every((caller) => caller.status !== 'pending'), 'callers pending')
		},
	}
}
