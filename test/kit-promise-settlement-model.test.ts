// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { IDBFactory } from 'fake-indexeddb'
import { createKit, type SyncPersistence } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { refusalIdentity } from '../src/sync/refusal'
import { deliveryQueue } from '../src/sync/delivery'
import {
	eraseIndexedDbStorage,
	indexedDbAdapter,
	StorageErasurePendingError,
} from '../src/sync/browser'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { nativeClient } from './fixture-sync/native-client'
// createKit loads this engine with a dynamic import. Load it up front: the module runner fetches
// it in wall-clock time, which the turn-counted `until` polls below must not have to cover.
import '../src/sync/collection'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('settlement:rows')
const mutation = makeFunctionReference<'mutation', { n: number }, string>('settlement:write')
const pump = () => new Promise<void>((resolve) => setImmediate(resolve))
function random(seed: number) {
	let state = seed
	return (max: number) => {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		return (state >>> 0) % max
	}
}
function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((yes) => {
		resolve = yes
	})
	return { promise, resolve }
}
// An observer never resolves the promise it owns. Logical time is an event-loop
// turn (also lets real IndexedDB and SQLite finish), not an elapsed-time race.
function ledger(seed: number) {
	const items: { label: string; settled: number; outcome?: 'success' | 'error'; code?: string }[] =
		[]
	function own<T>(label: string, promise: Promise<T>) {
		const item: (typeof items)[number] = { label, settled: 0 }
		items.push(item)
		void promise.then(
			() => {
				item.settled++
				item.outcome = 'success'
			},
			(cause) => {
				item.settled++
				item.outcome = 'error'
				item.code = cause?.code
			},
		)
		return item
	}
	async function until(predicate: () => boolean, label: string) {
		for (let tick = 0; tick < 400 && !predicate(); tick++) await pump()
		expect(predicate(), `seed=${seed}: ${label}; ${JSON.stringify(items)}`).toBe(true)
	}
	async function settled() {
		await until(() => items.every((item) => item.settled === 1), 'every owned promise settles')
		for (const item of items)
			if (item.outcome === 'error')
				expect(item.code, `seed=${seed}: coded rejection ${item.label}`).toEqual(expect.any(String))
	}
	return { own, until, settled, items }
}

// Memory (synchronous outbox) and IndexedDB (asynchronous durable outbox) give the two settlement
// interleavings; the SQLite adapters share IndexedDB's asynchronous shape.
for (const kind of ['memory', 'indexeddb'] as const)
	test(`${kind}: seeded public promise settlement model`, async () => {
		const storage = await testStorage(kind)
		const counts = {
			seeds: 0,
			promises: 0,
			events: Array.from({ length: 8 }, () => 0),
		}
		try {
			// Eight seeds force each of the eight events (seed % 8) and each terminal (seed % 3).
			const count = 8
			const first = Number(process.env.SETTLEMENT_SEED ?? 1)
			for (let seed = first; seed <= (process.env.SETTLEMENT_SEED ? first : count); seed++) {
				const choose = random(seed),
					scope = `settlement-${seed}`,
					net = nativeClient(seed % 2 ? 'simple' : 'react')
				if (process.env.SETTLEMENT_TRACE) console.log({ seed, kind, stage: 'start' })
				const observed = ledger(seed),
					channel = createMemoryInvalidationChannel()
				const calls: ReturnType<typeof deferred<string>>[] = []
				let closed = false,
					opened = 0
				const execute = vi.spyOn(net.client, 'mutation').mockImplementation(() => {
					const call = deferred<string>()
					calls.push(call)
					return call.promise
				})
				const kit = createKit({
					client: net.client,
					adapter: storage.store,
					scope,
					auth: false,
					channel,
				})
				const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
				async function answer() {
					for (let n = 0; n < 4; n++) await pump()
					if (net.connections() > opened) {
						await net.reconnect()
						opened = net.connections()
					}
					await observed.until(() => net.adds().length > 0, 'replacement native subscription')
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
				}
				try {
					observed.own('initial awaitSync', rows.utils.awaitSync())
					await pump()
					net.open()
					opened = net.connections()
					await observed.until(() => net.adds().length > 0, 'native subscription')
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
					await observed.until(() => rows.utils.getState().status === 'live', 'live snapshot')
					if (process.env.SETTLEMENT_TRACE) console.log({ seed, stage: 'live' })
					const reply = rows.mutations.write({ n: seed })
					observed.own('write', reply)
					observed.own('stored', reply.stored)
					await observed.until(() => calls.length === 1, 'native write handoff')
					expect(observed.items.find((item) => item.label === 'stored')?.outcome).toBe('success')
					// Every event is forced once per seed band; subsequent order and delays vary.
					const events = [seed % 8, ...Array.from({ length: 5 }, () => choose(8))]
					for (const event of events) {
						counts.events[event]++
						if (process.env.SETTLEMENT_TRACE) console.log({ seed, event })
						if (event === 0) observed.own('flushWrites', rows.utils.flushWrites())
						else if (event === 1) observed.own('resumeWrites', rows.utils.resumeWrites())
						else if (event === 2) {
							const id = rows.utils.getWriteState().pending[0]?.id
							if (id) observed.own('retryWrite', rows.utils.retryWrite(id))
						} else if (event === 3) {
							observed.own('scope null', kit.setScope(null))
							await observed.until(() => rows.utils.getState().status !== 'live', 'detached scope')
							observed.own('scope other', kit.setScope(`${scope}-other`))
							for (let n = 0; n < 3; n++) await pump()
							observed.own('scope back', kit.setScope(scope))
							for (let n = 0; n < 3; n++) await pump()
							await answer()
						} else if (event === 4) {
							channel.publish({ scope, origin: 'model-peer', kind: 'queue', identity: null })
						} else if (event === 5) {
							channel.publish({
								scope,
								origin: 'model-peer',
								kind: 'invalidate',
								identity: refusalIdentity(scope, 'settlement:rows', {}),
							})
							observed.own('refused awaitSync', rows.utils.awaitSync())
							for (let n = 0; n < 3; n++) await pump()
							channel.publish({
								scope,
								origin: 'model-peer',
								kind: 'recover',
								identity: refusalIdentity(scope, 'settlement:rows', {}),
							})
							await answer()
						} else if (event === 6) {
							observed.own('retryPersistence', rows.utils.retryPersistence())
						} else {
							observed.own('additional awaitSync', rows.utils.awaitSync())
						}
						for (let n = 0; n < 1 + choose(4); n++) await pump()
					}
					// Native success, purge and close are explicit terminating events. A pending
					// durable caller is permitted throughout the nonterminal prefix above.
					if (seed % 3 === 0) {
						for (const call of calls) call.resolve(`result:${seed}`)
					} else if (seed % 3 === 1) observed.own('purge', kit.purge())
					else {
						observed.own('close', kit.close())
						closed = true
					}
					for (let n = 0; n < 12; n++) await pump()
					if (!closed) {
						observed.own('final close', kit.close())
						closed = true
					}
					await observed.settled()
					counts.seeds++
					counts.promises += observed.items.length
				} catch (cause) {
					console.error({ seed, cause, promises: observed.items })
					throw cause
				} finally {
					for (const call of calls) call.resolve('late cleanup result')
					if (process.env.SETTLEMENT_TRACE) console.log({ seed, stage: 'cleanup' })
					await kit.close().catch(() => {})
					if (process.env.SETTLEMENT_TRACE) console.log({ seed, stage: 'kit cleaned' })
					const closing = net.client.close()
					if (net.connections() > opened) net.open()
					await closing
					execute.mockRestore()
				}
			}
			if (!process.env.SETTLEMENT_SEED) {
				expect(counts.events.every((count) => count > 0)).toBe(true)
			}
		} finally {
			await storage.cleanup()
			console.log(JSON.stringify({ kind, promiseSettlement: counts }))
		}
	}, 60000)

for (const terminal of ['purge', 'close'] as const)
	test(`per-item timers clear on ${terminal} with unresolved native calls`, async () => {
		const storage = await testStorage('memory'),
			native = deferred<string>()
		let calls = 0
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		const q = deliveryQueue({
			storage: storage.store,
			scope: `timers-${terminal}`,
			online: () => true,
			execute: () => {
				calls++
				return native.promise
			},
			ledger: (action) => action(),
			retryMs: 100000,
		})
		q.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		const observed = ledger(terminal === 'purge' ? 901 : 902)
		try {
			await q.flush()
			observed.own('write', q.enqueue('write', 'settlement:write', {}))
			await observed.until(() => calls === 1, 'native handoff')
			expect(vi.getTimerCount()).toBeGreaterThan(0)
			if (terminal === 'purge') {
				await q.purge()
				// Purge preserves the actual outcome of a call already handed to the SDK.
				expect(vi.getTimerCount()).toBe(0)
				native.resolve('native result after purge')
			} else {
				await q.close()
				q.closeStoredCallers()
			}
			await observed.settled()
			expect(vi.getTimerCount()).toBe(0)
			await vi.advanceTimersByTimeAsync(200000)
			expect(calls).toBe(1)
		} finally {
			native.resolve('late')
			await q.close()
			vi.useRealTimers()
			await storage.cleanup()
		}
	})

// Odd and even seeds take the two completions (protocol restored or erased).
for (let seed = 1; seed <= 2; seed++)
	test(`seed ${seed}: blocked erasure completion settles after peer release`, async () => {
		const choose = random(seed),
			indexedDB = new IDBFactory(),
			name = `settlement-erasure-${seed}`
		const adapter = await indexedDbAdapter({ indexedDB, name })
		const peer = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(name)
			request.onsuccess = () => resolve(request.result)
			request.onerror = () => reject(request.error)
		})
		const mark = async (version: number) =>
			new Promise<void>((resolve, reject) => {
				const tx = peer.transaction('scopes', 'readwrite')
				tx.objectStore('scopes').put(version, ['storage-protocol'])
				tx.oncomplete = () => resolve()
				tx.onabort = () => reject(tx.error)
			})
		const observed = ledger(1000 + seed)
		try {
			await mark(999)
			let pending: StorageErasurePendingError | undefined
			const request = eraseIndexedDbStorage({ indexedDB, name, operationTimeoutMs: 1 }).catch(
				(cause) => {
					expect(cause).toBeInstanceOf(StorageErasurePendingError)
					pending = cause
					throw cause
				},
			)
			observed.own('erasure request', request)
			// The actual IndexedDB request is blocked by peer; no fixture promise supplies completion.
			for (let tick = 0; tick < 1000 && !pending; tick++)
				await new Promise((resolve) => setTimeout(resolve, 1))
			expect(pending).toBeDefined()
			const completion = observed.own('erasure completion', pending!.completion)
			for (let n = 0; n < 1 + choose(8); n++) await pump()
			expect(completion.settled).toBe(0)
			if (seed % 2) await mark(1)
			peer.close()
			await observed.settled()
			await expect(pending!.completion).resolves.toEqual(
				seed % 2 ? undefined : expect.objectContaining({ code: 'STORAGE_ERASED' }),
			)
		} finally {
			peer.close()
			await adapter.close()
		}
	})

// One durable adapter: the viewer rule is the client's; storage contracts are proved in test/sync-*.
for (const kind of ['indexeddb'] as const)
	test(`${kind}: seeded viewer replacement and reconnect settlement model`, async () => {
		const storage = await testStorage(kind)
		const counts = {
			seeds: 0,
			promises: 0,
			reconnects: 0,
			viewerChanges: 0,
			deliveries: 0,
			closedCallers: 0,
		}
		try {
			// Seed parity picks the SDK and whether viewer A returns before reconnect.
			for (let seed = 1; seed <= 2; seed++) {
				const choose = random(seed + 200),
					net = nativeClient(seed % 2 ? 'simple' : 'react')
				const scope = `viewer-settlement-${seed}`,
					observed = ledger(seed + 200)
				const kit = createKit({ client: net.client, scope, adapter: storage.store })
				const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
				let opened = false
				try {
					observed.own('authenticated awaitSync', rows.utils.awaitSync())
					await pump()
					net.open()
					opened = true
					net.client.setAuth(
						async () => `viewer-A-${seed}`,
						() => {},
					)
					for (let n = 0; n < 8; n++) await pump()
					await observed.until(() => net.adds().length > 0, 'authenticated subscription')
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
					await observed.until(() => rows.utils.getWriteState().canDeliver, 'viewer A confirmed')
					net.disconnect()
					const reply = rows.mutations.write({ n: seed })
					const result = observed.own('offline write', reply)
					const stored = observed.own('offline stored', reply.stored)
					await observed.until(() => stored.settled === 1, 'durable offline admission')
					expect(stored.outcome).toBe('success')
					expect(net.mutations()).toHaveLength(0)
					const id = rows.utils.getWriteState().pending[0]!.id
					const commands = [
						() => rows.utils.flushWrites(),
						() => rows.utils.resumeWrites(),
						() => rows.utils.retryWrite(id),
					]
					for (let step = 0; step < 3; step++) {
						const command = choose(commands.length)
						observed.own(`offline command ${command}`, commands[command]!())
						for (let n = 0; n < 1 + choose(4); n++) await pump()
					}
					observed.own('viewer detach', kit.setScope(null))
					net.client.setAuth(
						async () => `viewer-B-${seed}`,
						() => {},
					)
					counts.viewerChanges++
					for (let n = 0; n < 2 + choose(5); n++) await pump()
					if (seed % 2) {
						net.client.setAuth(
							async () => `viewer-A-returned-${seed}`,
							() => {},
						)
						counts.viewerChanges++
					}
					observed.own('viewer scope return', kit.setScope(scope))
					for (let n = 0; n < 8; n++) await pump()
					const reconnect = net.reconnect()
					observed.own('reconnect', reconnect)
					await reconnect
					counts.reconnects++
					for (let n = 0; n < 8; n++) await pump()
					await observed.until(() => net.adds().length > 0, 'reconnected native subscription')
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
					if (seed % 2) {
						await observed.until(
							() => net.mutations().length === 1,
							'same-scope durable delivery after viewer return',
						)
						net.resolveMutation()
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
						await observed.until(() => result.settled === 1, 'actual native result')
						expect(result.outcome).toBe('success')
						counts.deliveries++
					} else counts.closedCallers++
					observed.own('viewer final close', kit.close())
					await observed.settled()
					counts.seeds++
					counts.promises += observed.items.length
				} finally {
					await kit.close().catch(() => {})
					const closing = net.client.close()
					if (!opened) net.open()
					await closing
				}
			}
		} finally {
			await storage.cleanup()
			console.log(JSON.stringify({ kind, viewerSettlement: counts }))
		}
	}, 30000)

for (const kind of storageKinds)
	test(`${kind}: seeded admission storage failure settles write and stored`, async () => {
		const storage = await testStorage(kind)
		let failures = 0,
			calls = 0
		try {
			for (let seed = 1; seed <= 2; seed++) {
				const choose = random(seed + 300),
					observed = ledger(seed + 300)
				let failAdmission = true
				const adapter: SyncPersistence = {
					...storage.store,
					async outbox(scope, change, select) {
						return storage.store.outbox!(
							scope,
							(state) => {
								const before = state.entries.length,
									result = change(state)
								if (failAdmission && state.entries.length > before) {
									failAdmission = false
									failures++
									throw Object.assign(new Error('model admission unavailable'), {
										code: 'MODEL_STORAGE',
									})
								}
								return result
							},
							select,
						)
					},
				}
				const q = deliveryQueue({
					storage: adapter,
					scope: `admission-${seed}`,
					online: () => true,
					execute: async () => {
						calls++
						return 'unexpected'
					},
					ledger: (action) => action(),
				})
				q.register('write', {
					targets: new Set(['rows']),
					activate: (_a, _id, answer) => answer(),
					landed: async () => false,
					confirmed() {},
				})
				try {
					await q.flush()
					const reply = q.enqueue('write', 'settlement:write', { n: seed })
					const caller = observed.own('failed admission write', reply)
					const stored = observed.own('failed admission stored', reply.stored)
					for (let tick = 0; tick < 1 + choose(8); tick++) await pump()
					observed.own('failed admission flush', q.flush())
					await observed.settled()
					expect(caller.outcome).toBe('error')
					expect(stored.outcome).toBe('error')
					expect(
						await storage.store.outbox!(`admission-${seed}`, (state) => state.entries.length),
					).toBe(0)
				} finally {
					await q.close()
					q.closeStoredCallers()
				}
			}
			expect(failures).toBe(2)
			expect(calls).toBe(0)
		} finally {
			await storage.cleanup()
			console.log(JSON.stringify({ kind, admissionSettlement: { seeds: 2, failures, calls } }))
		}
	})
