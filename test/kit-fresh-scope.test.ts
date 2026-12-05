// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import type { DeliveryWrite } from '../src/sync/delivery'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('fresh:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('fresh:write')
const key = JSON.stringify([1, 'a', 'collection', 'fresh:rows', 'private', null, '', '{}', true])
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
// Server evidence arrives through SDK state, so both SDKs run, each on a durable adapter.
for (const [sdk, kind] of [
	['simple', 'indexeddb'],
	['react', 'node'],
] as const)
	test(`${sdk} ${kind} fresh initial scope restores offline but gates delivery until its server evidence`, async () => {
		const fixture = await testStorage(kind)
		await fixture.store.write('a', key, '[{"_id":"saved"}]')
		const entry: DeliveryWrite = {
			id: 'queued',
			name: 'fresh:write',
			args: '{}',
			fingerprint: 'private\nwrite\nfresh:write',
			createdAt: 1,
			collectionId: 'private',
			targets: ['private'],
			delivery: 'queued',
		}
		await fixture.store.outbox!('a', (state) => state.entries.push(entry))
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: fixture.store, scope: 'a' })
		const rows = kit.collection({ id: 'private', query, mutations: { write: mutation } })
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await rows.preload()
			await derived.preload()
			expect(rows.toArray.map((r) => r._id)).toEqual(['saved'])
			expect(derived.toArray.map((r) => r._id)).toEqual(['saved'])
			expect(rows.utils.getState().status).toBe('historical')
			net.open()
			await tick()
			await tick()
			expect(net.mutations()).toHaveLength(0)
			const outcome = rows.mutations.write().catch((cause: Error) => cause)
			await rows.utils.flushWrites()
			expect(await Promise.race([outcome, tick().then(() => 'pending')])).toBe('pending')
			expect((await fixture.store.outbox!('a', (state) => state.entries)).length).toBe(2)
			expect(net.mutations()).toHaveLength(0)
			expect(await fixture.store.read('a', key)).toBe('[{"_id":"saved"}]')
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
			await rows.utils.awaitSync()
			await expect.poll(() => net.mutations().length).toBe(1)
			net.rejectMutation()
			await expect.poll(() => net.mutations().length).toBe(2)
			net.rejectMutation()
			await rows.utils.flushWrites()
			expect(await outcome).toBeInstanceOf(Error)
			expect(await fixture.store.read('a', key)).toBe('[{"_id":"server"}]')
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			await net.client.close()
			await fixture.cleanup()
		}
	})
