// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import {
	makeFunctionReference,
	type FunctionReference,
	type DefaultFunctionArgs,
} from 'convex/server'
import { createKit, openedScopeRegistry, type KitClient, type SyncPersistence } from '../src/sync'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { bindScopePersistence } from '../src/sync/opened-scopes'
import { storageKinds, testStorage } from './fixture-sync/stores'

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((yes) => {
		resolve = yes
	})
	return { promise, resolve }
}
type CallerOutcome = { value: string | Error }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

// Queue-level purge goes through the shared outbox contract, so each case runs on one adapter
// (rotated). Registry retirement erases scopes inside each adapter and keeps all four.
for (const [kind, serverLedger] of [
	['memory', false],
	['indexeddb', true],
] as const)
	test(`${kind}: purge never reports a command purged before a later server application (ledger=${serverLedger})`, async () => {
		const storage = await testStorage(kind)
		try {
			for (let stage = 0; stage < 4; stage++) {
				const scope = `purge-${serverLedger}-${stage}`
				const native = deferred<string>(),
					entered = deferred<void>(),
					release = deferred<void>()
				let online = stage !== 0,
					calls = 0,
					applied = false,
					confirmed = 0
				const outcome: CallerOutcome = { value: 'pending' }
				const adapter: SyncPersistence = {
					...storage.store,
					async outbox(s, change, select) {
						let sent = false
						const result = await storage.store.outbox!(
							s,
							(state) => {
								const before = state.entries.map((row) =>
									'delivery' in row ? row.delivery : undefined,
								)
								const value = change(state)
								sent =
									before.includes('queued') &&
									state.entries.some(
										(row) => ('delivery' in row ? row.delivery : undefined) === 'sent',
									)
								return value
							},
							select,
						)
						if (stage === 1 && sent) {
							entered.resolve()
							await release.promise
						}
						return result
					},
				}
				const q = deliveryQueue({
					storage: adapter,
					scope,
					serverLedger,
					online: () => online,
					execute: async () => {
						calls++
						entered.resolve()
						const value = await native.promise
						applied = true
						return value
					},
					ledger: (action) => action(),
					retryMs: 100000,
				})
				q.register('write', {
					targets: new Set(['rows']),
					activate: (_a, _id, answer) => answer(),
					landed: async () => false,
					confirmed() {
						confirmed++
					},
				})
				await q.flush()
				const reply = q.enqueue('write', 'purge:write', { stage })
				void reply.then(
					(value) => {
						outcome.value = String(value)
					},
					(cause) => {
						outcome.value = cause
					},
				)
				if (stage === 0) await q.flush()
				else await entered.promise
				if (stage === 3) {
					native.resolve('applied')
					await reply
				}
				const purging = q.purge()
				release.resolve()
				await purging
				if (stage < 2) {
					await expect(reply).rejects.toMatchObject({
						name: 'WritesPurgedError',
						code: 'WRITES_PURGED',
					})
				} else if (stage === 2) {
					expect(outcome.value).toBe('pending')
					native.resolve('applied')
					await expect(reply).resolves.toBe('applied')
					expect(confirmed).toBe(0)
				}
				online = true
				native.resolve('applied')
				await q.retry()
				for (let turn = 0; turn < 4; turn++) await tick()
				expect(calls).toBe(stage < 2 ? 0 : 1)
				if (
					outcome.value instanceof Error &&
					'code' in outcome.value &&
					outcome.value.code === 'WRITES_PURGED'
				)
					expect(applied).toBe(false)
				expect(await storage.store.outbox!(scope, (state) => state.entries)).toEqual([])
				await q.close()
			}
		} finally {
			await storage.cleanup()
		}
	})

for (const kind of ['node'] as const)
	test(`${kind}: kit.purge gives a waiting offline caller a stable typed cancellation`, async () => {
		const storage = await testStorage(kind)
		let online = false,
			calls = 0
		const query = makeFunctionReference<'query', {}, { _id: string }[]>('purge:rows')
		const kit = createKit({
			scope: 'A',
			adapter: storage.store,
			// SAFETY: the fixture only serves the declared rows query and write mutation.
			client: {
				connectionState: () => ({ isWebSocketConnected: online }),
				onUpdate(
					_ref: FunctionReference<'query'>,
					_args: DefaultFunctionArgs,
					receive: (rows: { _id: string }[]) => void,
				) {
					queueMicrotask(() => receive([]))
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [] })
				},
				mutation: async () => {
					calls++
					return 'applied'
				},
			} as KitClient,
		})
		const rows = kit.collection({
			id: 'rows',
			query,
			mutations: {
				write: {
					mutation: makeFunctionReference<'mutation', {}, string>('purge:write'),
					landed: () => false,
				},
			},
		})
		try {
			await rows.preload()
			await rows.utils.awaitSync()
			const reply = rows.mutations.write({})
			void reply.catch(() => {})
			await rows.utils.flushWrites()
			await kit.purge()
			await expect(reply).rejects.toMatchObject({
				name: 'WritesPurgedError',
				code: 'WRITES_PURGED',
			})
			online = true
			expect(calls).toBe(0)
		} finally {
			await kit.close()
			await storage.cleanup()
		}
	})

for (const [kind, serverLedger] of [
	['expo', false],
	['node', true],
] as const)
	test(`${kind}: purge preserves a sent definitive server rejection (ledger=${serverLedger})`, async () => {
		const storage = await testStorage(kind),
			entered = deferred<void>(),
			release = deferred<void>()
		const refusal = new Error('definitive server refusal')
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'sent-refusal',
			serverLedger,
			online: () => true,
			ledger: (action) => action(),
			execute: async () => {
				entered.resolve()
				await release.promise
				throw refusal
			},
		})
		q.register('write', {
			targets: new Set(['rows']),
			activate: (_a, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		try {
			const reply = q.enqueue('write', 'purge:write', {})
			void reply.catch(() => {})
			await entered.promise
			await q.purge()
			await q.close()
			release.resolve()
			await expect(reply).rejects.toBe(refusal)
			expect(await storage.store.outbox!('sent-refusal', (state) => state.failed)).toEqual([])
		} finally {
			release.resolve()
			await q.close()
			await storage.cleanup()
		}
	})

for (const kind of ['indexeddb'] as const)
	test(`${kind}: a second purge cannot call a peer's already sent command unsent`, async () => {
		const storage = await testStorage(kind),
			entered = deferred<void>(),
			native = deferred<string>()
		const config = {
			storage: storage.store,
			scope: 'peer-purge',
			ledger: <T>(action: () => Promise<T>) => action(),
		}
		const definition: DeliveryDefinition = {
			targets: new Set(['rows']),
			activate: (_a, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		}
		const a = deliveryQueue({ ...config, online: () => false, execute: async () => 'unused' })
		a.register('write', definition)
		const reply = a.enqueue('write', 'purge:write', {})
		void reply.catch(() => {})
		await a.flush()
		const b = deliveryQueue({
			...config,
			online: () => true,
			execute: async () => {
				entered.resolve()
				return native.promise
			},
		})
		b.register('write', definition)
		try {
			await entered.promise
			await b.purge()
			await a.purge()
			await expect(reply).rejects.toMatchObject({
				name: 'WriteOutcomeUnknownError',
				code: 'WRITE_OUTCOME_UNKNOWN',
			})
			native.resolve('applied')
			await tick()
			expect(await storage.store.outbox!('peer-purge', (state) => state.entries)).toEqual([])
		} finally {
			native.resolve('applied')
			await a.close()
			await b.close()
			await storage.cleanup()
		}
	})

for (const kind of ['expo'] as const)
	test(`${kind}: purge fences a caller before its admission commits`, async () => {
		const storage = await testStorage(kind)
		let calls = 0
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'admission-purge',
			online: () => true,
			ledger: (action) => action(),
			execute: async () => {
				calls++
				return 'applied'
			},
		})
		q.register('write', {
			targets: new Set(['rows']),
			activate: (_a, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		try {
			const reply = q.enqueue('write', 'purge:write', {})
			void reply.catch(() => {})
			await q.purge()
			await expect(reply).rejects.toMatchObject({ code: 'WRITES_PURGED' })
			expect(calls).toBe(0)
			expect(await storage.store.outbox!('admission-purge', (state) => state.entries)).toEqual([])
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})

for (const kind of storageKinds)
	test(`${kind}: registry retirement rejects a waiting caller with its distinct stable code`, async () => {
		const storage = await testStorage(kind)
		const registry = openedScopeRegistry({ adapter: storage.store, deployment: 'purge-contract' })
		await registry.activate('purge-contract:A')
		const q = deliveryQueue({
			storage: bindScopePersistence(registry.adapter, 'purge-contract:A'),
			scope: 'purge-contract:A',
			online: () => false,
			ledger: (action) => action(),
			execute: async () => null,
		})
		q.register('write', {
			targets: new Set(['rows']),
			activate: (_a, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		try {
			const reply = q.enqueue('write', 'purge:write', {})
			void reply.catch(() => {})
			await q.flush()
			await registry.purgeOtherScopes({ keep: 'purge-contract:B' })
			await expect(reply).rejects.toMatchObject({
				name: 'ScopeRetiredError',
				code: 'SCOPE_RETIRED',
			})
		} finally {
			await q.close()
			registry.close()
			await storage.cleanup()
		}
	})
