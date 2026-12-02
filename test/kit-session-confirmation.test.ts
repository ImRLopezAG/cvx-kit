// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter, openedScopeRegistry } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('session:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('session:write')
const key = JSON.stringify([1, 'A', 'collection', 'session:rows', 'rows', null, '', '{}', true])
const queued: DeliveryWrite = {
	id: 'queued',
	name: 'session:write',
	args: '{}',
	fingerprint: 'rows\nwrite\nsession:write',
	createdAt: 1,
	collectionId: 'rows',
	targets: ['rows'],
	delivery: 'queued',
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	for (const path of ['initial', 'pending', 'roundtrip', 'retired'] as const)
		test(`${sdk} ${path} session confirms preparation exactly once before enabling effects`, async () => {
			const adapter = memoryAdapter(),
				net = nativeClient(sdk)
			const registry = openedScopeRegistry({ adapter, deployment: 'test' })
			await adapter.outbox!('A', (state) => state.entries.push(queued))
			await adapter.write('A', key, '[{"_id":"saved"}]')
			let opened = false
			const calls: boolean[] = []
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const kit = createKit({
				client: net.client,
				adapter: registry.adapter,
				scope: path === 'pending' ? null : 'A',
				beforeScope: async (_scope, { confirmed }) => {
					calls.push(confirmed)
					if (confirmed) await gate
					await registry.activate('A')
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
			const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
			const dependent = derived.subscribeChanges(() => {})
			try {
				if (path === 'pending') rows.startSyncImmediate()
				else await rows.preload()
				if (path === 'pending') await kit.setScope('A')
				await derived.preload()
				if (path === 'roundtrip') {
					await kit.setScope(null)
					await kit.setScope('A')
				}
				if (path === 'retired') {
					await registry.purgeOtherScopes({ keep: 'test:other' })
					await registry.activate('A')
					await adapter.outbox!('A', (state) => state.entries.push(queued))
					await adapter.write('A', key, '[{"_id":"saved"}]')
					await kit.setScope('A')
				}
				await expect.poll(() => calls.length).toBe(path === 'pending' || path === 'initial' ? 1 : 2)
				expect(calls.every((value) => !value)).toBe(true)
				net.open()
				opened = true
				await tick()
				net.client.setAuth(
					async () => 'token',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
				await expect.poll(() => calls.filter(Boolean).length).toBe(1)
				expect(await adapter.read('A', key)).toBe('[{"_id":"saved"}]')
				expect(net.mutations()).toHaveLength(0)
				const reply = rows.mutations.write()
				let stored = 'pending',
					settled = false
				void reply.stored.then(
					() => {
						stored = 'resolved'
					},
					() => {
						stored = 'rejected'
					},
				)
				void reply.then(
					() => {
						settled = true
					},
					() => {
						settled = true
					},
				)
				await tick()
				expect(stored).toBe('pending')
				expect(settled).toBe(false)
				expect(rows.utils.getWriteState().canDeliver).toBe(false)
				expect(await adapter.read('A', key)).toBe('[{"_id":"saved"}]')
				expect(
					await adapter.outbox!('A', (state) => state.entries.map((entry) => entry.id)),
				).toEqual(['queued'])
				expect(net.mutations()).toHaveLength(0)
				release()
				await expect.poll(() => rows.utils.getState().status).toBe('live')
				expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
				expect(derived.toArray.map((row) => row._id)).toEqual(['server'])
				await reply.stored
				for (let count = 1; count <= 2; count++) {
					await expect.poll(() => net.mutations().length).toBe(count)
					net.rejectMutation()
				}
				await expect(reply).rejects.toThrow('rejected')
				await rows.utils.flushWrites()
				await expect.poll(() => adapter.read('A', key)).toBe('[{"_id":"server"}]')
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
				await tick()
				expect(calls.filter(Boolean)).toHaveLength(1)
			} finally {
				release()
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close().catch(() => {})
				if (!opened) net.open()
				await net.client.close()
				registry.close()
			}
		})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} never-connected reopened scope has no renewed historical preview or provisional admission`, async () => {
		const adapter = memoryAdapter(),
			net = nativeClient(sdk)
		await adapter.write('A', key, '[{"_id":"saved"}]')
		const kit = createKit({ client: net.client, adapter, scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await rows.preload()
			await derived.preload()
			await kit.setScope(null)
			await kit.setScope('A')
			await tick()
			expect(rows.toArray).toEqual([])
			expect(derived.toArray).toEqual([])
			expect(rows.utils.getState().status).toBe('loading')
			await expect(rows.mutations.write()).rejects.toThrow('viewer is not confirmed')
			expect(net.mutations()).toHaveLength(0)
			expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			net.open()
			await net.client.close()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} standalone preparation confirms before saving`, async () => {
		const adapter = memoryAdapter(),
			net = nativeClient(sdk)
		await adapter.write('A', key, '[{"_id":"saved"}]')
		const calls: boolean[] = []
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const rows = kitCollection({
			client: net.client,
			adapter,
			scope: 'A',
			id: 'rows',
			query,
			beforeScope: async (_scope, { confirmed }) => {
				calls.push(confirmed)
				if (confirmed) await gate
			},
		})
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await rows.preload()
			await derived.preload()
			net.open()
			await tick()
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
			await expect.poll(() => calls).toEqual([false, true])
			expect(await adapter.read('A', key)).toBe('[{"_id":"saved"}]')
			release()
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['server'])
			await expect.poll(() => adapter.read('A', key)).toBe('[{"_id":"server"}]')
		} finally {
			release()
			dependent.unsubscribe()
			await derived.cleanup()
			await rows.utils.close()
			await net.client.close()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	for (const ending of ['resolve', 'reject'] as const)
		test(`${sdk} standalone close cancels confirmed preparation before ${ending}`, async () => {
			const adapter = memoryAdapter(),
				net = nativeClient(sdk)
			await adapter.write('A', key, '[{"_id":"saved"}]')
			let release!: () => void, reject!: (cause: Error) => void
			let confirming = false
			const gate = new Promise<void>((yes, no) => {
				release = yes
				reject = no
			})
			const rows = kitCollection({
				client: net.client,
				adapter,
				scope: 'A',
				id: 'rows',
				query,
				beforeScope: async (_scope, { confirmed }) => {
					if (confirmed) {
						confirming = true
						await gate
					}
				},
			})
			const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
			const dependent = derived.subscribeChanges(() => {})
			try {
				await rows.preload()
				await derived.preload()
				net.open()
				await tick()
				net.client.setAuth(
					async () => 'token',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
				await expect.poll(() => confirming).toBe(true)
				await rows.utils.close()
				if (ending === 'resolve') release()
				else reject(new Error('late failure'))
				await tick()
				await tick()
				expect(rows.utils.getState().status).toBe('closed')
				expect(await adapter.read('A', key)).toBe('[{"_id":"saved"}]')
			} finally {
				release()
				dependent.unsubscribe()
				await derived.cleanup()
				await rows.utils.close()
				await net.client.close()
			}
		})
