// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { IDBFactory } from 'fake-indexeddb'
import { makeFunctionReference } from 'convex/server'
import { createKit, type KitClient } from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'

const definition: DeliveryDefinition = {
	targets: new Set(['rows']),
	activate: (_args, _id, answer) => answer(),
	landed: async () => false,
	confirmed() {},
}

test.each(storageKinds)(
	'%s ledger allocates a fresh client after durable metadata disappears',
	async (kind) => {
		const fixture = await testStorage(kind)
		const envelopes: unknown[] = []
		const queue = deliveryQueue({
			storage: fixture.store,
			scope: 'viewer',
			serverLedger: true,
			online: () => true,
			ledger: (action) => action(),
			execute: async (_ref, args) => {
				envelopes.push(args._sync)
				return null
			},
		})
		queue.register('rows', definition)
		try {
			await queue.enqueue('rows', 'reset:write', {})
			await queue.flush()
			await fixture.store.outbox!('viewer', (state) => {
				delete state.engine
			})
			await expect(queue.enqueue('rows', 'reset:write', {})).resolves.toBeNull()
			await queue.flush()
			expect(envelopes).toHaveLength(2)
			expect(envelopes[0]).toMatchObject({ seq: 1 })
			expect(envelopes[1]).toMatchObject({ seq: 1 })
			expect(envelopes[1]).not.toEqual(envelopes[0])
			expect(queue.state().storageUnavailable).toBe(false)
		} finally {
			await queue.close()
			await fixture.cleanup()
		}
	},
)

function completed<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})
}
const query = makeFunctionReference<'query', {}, { _id: string }[]>('reset:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('reset:write')

test.each(['next write', 'retryPersistence', 'same-scope setScope'] as const)(
	'deleting live ledger IndexedDB recovers through %s with a new client id',
	async (recovery) => {
		const indexedDB = new IDBFactory(),
			name = crypto.randomUUID()
		const adapter = await indexedDbAdapter({ indexedDB, name })
		const envelopes: unknown[] = []
		const kit = createKit({
			adapter,
			scope: 'viewer',
			serverLedger: true,
			client: {
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([{ _id: 'row' }]))
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'row' }] })
				},
				// SAFETY: the fixture dispatches only reset:write, whose return type is null.
				mutation: (async (_ref, args) => {
					envelopes.push(args._sync)
					return null
				}) as NonNullable<KitClient['mutation']>,
			},
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await rows.preload()
			await derived.preload()
			await rows.utils.awaitSync()
			await rows.mutations.write()
			await rows.utils.flushWrites()
			await completed(indexedDB.deleteDatabase(name))
			if (recovery === 'retryPersistence') await rows.utils.retryPersistence()
			if (recovery === 'same-scope setScope') await kit.setScope('viewer')
			await expect(rows.mutations.write()).resolves.toBeNull()
			await rows.utils.flushWrites()
			expect(envelopes).toHaveLength(2)
			expect(envelopes[0]).toMatchObject({ seq: 1 })
			expect(envelopes[1]).toMatchObject({ seq: 1 })
			expect(envelopes[1]).not.toEqual(envelopes[0])
			expect(rows.utils.getWriteState().storageUnavailable).toBe(false)
			expect(rows.toArray.map((row) => row._id)).toEqual(['row'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['row'])
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			await adapter.close()
		}
	},
)

test.each(storageKinds)(
	'%s recovering missing ledger metadata never rewrites an already queued envelope',
	async (kind) => {
		const fixture = await testStorage(kind)
		let online = false
		const envelopes: unknown[] = []
		const queue = deliveryQueue({
			storage: fixture.store,
			scope: 'viewer',
			serverLedger: true,
			online: () => online,
			ledger: (action) => action(),
			execute: async (_ref, args) => {
				envelopes.push(args._sync)
				return null
			},
		})
		queue.register('rows', definition)
		try {
			const first = queue.enqueue('rows', 'reset:write', {})
			void first.catch(() => {})
			await queue.flush()
			const original = await fixture.store.outbox!('viewer', (state) => {
				delete state.engine
				return structuredClone(state.entries[0])
			})
			const second = queue.enqueue('rows', 'reset:write', {})
			void second.catch(() => {})
			await queue.flush()
			const entries = await fixture.store.outbox!('viewer', (state) => state.entries)
			expect(entries[0]).toEqual(original)
			online = true
			queue.changed()
			await expect(Promise.all([first, second])).resolves.toEqual([null, null])
			await queue.flush()
			expect(envelopes).toHaveLength(2)
			expect(envelopes[0]).toMatchObject({ seq: 1 })
			expect(envelopes[1]).toMatchObject({ seq: 1 })
			expect(envelopes[0]).not.toEqual(envelopes[1])
		} finally {
			await queue.close()
			await fixture.cleanup()
		}
	},
)
