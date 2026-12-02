// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('continuity:rows')
const mutation = makeFunctionReference<'mutation', { name: string }, null>('continuity:write')
const key = JSON.stringify([1, 'A', 'collection', 'continuity:rows', 'rows', null, '', '{}', true])
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	for (const prediction of [false, true])
		for (const registered of [false, true])
			test(`${sdk} ${registered ? 'registry' : 'plain'} confirmed preparation displays current rows${prediction ? ' with queued predictions' : ''}`, async () => {
				const adapter = memoryAdapter(),
					net = nativeClient(sdk)
				await adapter.write('A', key, '[{"_id":"one","name":"saved"}]')
				if (prediction) {
					const entry: DeliveryWrite = {
						id: 'queued',
						name: 'continuity:write',
						args: '{"name":"predicted"}',
						fingerprint: 'rows\nwrite\ncontinuity:write',
						createdAt: 1,
						collectionId: 'rows',
						targets: ['rows'],
						delivery: 'queued',
					}
					await adapter.outbox!('A', (state) => state.entries.push(entry))
				}
				const registry = registered
					? openedScopeRegistry({ adapter, deployment: 'test' })
					: undefined
				let release!: () => void
				let preparing = false
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				const kit = createKit({
					client: net.client,
					adapter: registry?.adapter ?? adapter,
					scope: 'A',
					beforeScope: async (_scope, { confirmed }) => {
						if (confirmed) {
							preparing = true
							await gate
							await registry?.activate('A')
						}
					},
				})
				const rows = kit.collection({
					id: 'rows',
					query,
					mutations: {
						write: {
							mutation,
							optimistic: (args, tx) =>
								tx.update('one', (row) => {
									row.name = args.name
								}),
						},
					},
				})
				const frames: string[][] = [],
					changes: { type: string; key: unknown }[] = []
				const off = rows.subscribeChanges((items) => {
					frames.push(rows.toArray.map((row) => row.name))
					changes.push(...items.map(({ type, key }) => ({ type, key })))
				})
				const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
				const dependent = derived.subscribeChanges(() => {})
				try {
					await rows.preload()
					await derived.preload()
					expect(rows.toArray.map((r) => r.name)).toEqual([prediction ? 'predicted' : 'saved'])
					expect(derived.toArray.map((r) => r.name)).toEqual([prediction ? 'predicted' : 'saved'])
					frames.length = 0
					changes.length = 0
					net.open()
					await tick()
					net.client.setAuth(
						async () => 'token',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'live' }])
					await expect.poll(() => preparing).toBe(true)
					await new Promise((resolve) => setTimeout(resolve, 200))
					expect(rows.toArray.map((r) => r.name)).toEqual([prediction ? 'predicted' : 'live'])
					expect(derived.toArray.map((r) => r.name)).toEqual([prediction ? 'predicted' : 'live'])
					expect(rows.utils.getState().status).toBe('live')
					expect(net.mutations()).toHaveLength(0)
					const name = prediction ? 'predicted' : 'live'
					const reply = rows.mutations.write({ name })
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
					expect(rows.toArray.map((row) => row.name)).toEqual([name])
					expect(derived.toArray.map((row) => row.name)).toEqual([name])
					expect(
						await adapter.outbox!('A', (state) => state.entries.map((entry) => entry.id)),
					).toEqual(prediction ? ['queued'] : [])
					expect(net.mutations()).toHaveLength(0)
					expect(await adapter.read('A', key)).toBe('[{"_id":"one","name":"saved"}]')
					release()
					await expect.poll(() => rows.utils.getState().status).toBe('live')
					expect(frames.every((frame) => frame.length === 1)).toBe(true)
					expect(changes.some((item) => item.type === 'delete' && item.key === 'one')).toBe(false)
					expect(rows.toArray[0].name).toBe(prediction ? 'predicted' : 'live')
					expect(derived.toArray[0].name).toBe(prediction ? 'predicted' : 'live')
					await reply.stored
					for (let count = 1; count <= (prediction ? 2 : 1); count++) {
						await expect.poll(() => net.mutations().length).toBe(count)
						net.rejectMutation()
					}
					await expect(reply).rejects.toThrow('rejected')
					await rows.utils.flushWrites()
				} finally {
					release()
					off.unsubscribe()
					dependent.unsubscribe()
					await derived.cleanup()
					await kit.close().catch(() => {})
					await net.client.close()
					registry?.close()
				}
			})

for (const sdk of ['simple', 'react'] as const)
	for (const ending of ['rejected', 'refused', 'switched'] as const)
		test(`${sdk} confirmed preparation clears current rows when ${ending}`, async () => {
			const adapter = memoryAdapter(),
				net = nativeClient(sdk)
			await adapter.write('A', key, '[{"_id":"one","name":"saved"}]')
			let release!: () => void, reject!: (cause: Error) => void
			let preparing = false
			const gate = new Promise<void>((yes, no) => {
				release = yes
				reject = no
			})
			const kit = createKit({
				client: net.client,
				adapter,
				scope: 'A',
				beforeScope: async (scope, { confirmed }) => {
					if (confirmed && scope === 'A') {
						preparing = true
						await gate
					}
				},
			})
			const rows = kit.collection({ id: 'rows', query })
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
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'live' }])
				await expect.poll(() => preparing).toBe(true)
				expect(rows.toArray[0].name).toBe('live')
				expect(derived.toArray[0].name).toBe('live')
				if (ending === 'rejected') reject(new Error('cleanup refused'))
				else if (ending === 'refused') net.transition(net.adds().at(-1)!.queryId, 'failure')
				else await kit.setScope(null)
				if (ending === 'rejected') {
					await tick()
					expect(rows.toArray).toEqual([])
					expect(derived.toArray).toEqual([])
					expect(rows.utils.getState().status).not.toBe('live')
					expect(net.mutations()).toHaveLength(0)
					expect(rows.utils.getWriteState().canDeliver).toBe(false)
				} else {
					await expect.poll(() => rows.size).toBe(0)
					await expect.poll(() => derived.size).toBe(0)
					expect(rows.utils.getState().status).not.toBe('live')
				}
			} finally {
				release()
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} storage failure attaching a confirmed scope retains current native rows without delivery`, async () => {
		const storage = memoryAdapter(),
			net = nativeClient(sdk)
		await storage.write('A', key, '[{"_id":"one","name":"saved"}]')
		let fail = false
		const adapter = {
			...storage,
			pending: (scope: string) =>
				fail ? Promise.reject(new Error('disk unavailable')) : storage.pending(scope),
		}
		const kit = createKit({
			client: net.client,
			adapter,
			scope: 'A',
			beforeScope: (_scope, { confirmed }) => {
				if (confirmed) fail = true
			},
		})
		const rows = kit.collection({ id: 'rows', query })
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
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'live' }])
			await expect.poll(() => fail).toBe(true)
			await tick()
			expect(rows.toArray.map((row) => row.name)).toEqual(['live'])
			expect(derived.toArray.map((row) => row.name)).toEqual(['live'])
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			expect(net.mutations()).toHaveLength(0)
		} finally {
			fail = false
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
