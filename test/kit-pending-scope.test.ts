// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { testKit } from '../src/sync/testing'
import type { DeliveryWrite } from '../src/sync/delivery'
import { refusalIdentity } from '../src/sync/refusal'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:private')
const mutation = makeFunctionReference<'mutation', {}, null>('rows:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const key = (scope: string) =>
	JSON.stringify([1, scope, 'collection', 'rows:private', 'private', null, '', '{}', true])
// Every adapter once, SDK alternating.
for (const [sdk, kinds] of [
	['simple', ['memory', 'indexeddb']],
	['react', ['node', 'expo']],
] as const)
	test.each(kinds)(
		`${sdk} %s host gate isolates pending auth and reopens confirmed viewers`,
		async (kind) => {
			const fixture = await testStorage(kind),
				net = nativeClient(sdk)
			const stop =
				'watchQuery' in net.client
					? net.client.watchQuery(query, {}).onUpdate(() => {})
					: net.client.onUpdate(query, {}, () => {})
			net.open()
			net.client.setAuth(
				async () => 'alice-token',
				() => {},
			)
			await tick()
			const id = net.adds()[0]!.queryId
			net.transition(id, 'success', [{ _id: 'alice' }])
			await tick()
			const refusal = refusalIdentity('bob', 'rows:private', {})
			await fixture.store.mark('bob', refusal)
			const sent: DeliveryWrite = {
				id: 'sent',
				name: 'rows:write',
				args: '{}',
				fingerprint: 'private\nwrite\nrows:write',
				createdAt: 1,
				collectionId: 'private',
				targets: ['private'],
				delivery: 'sent',
				sentBy: 'foreign',
			}
			const queued: DeliveryWrite = {
				...sent,
				id: 'queued',
				createdAt: 2,
				delivery: 'queued',
				sentBy: undefined,
			}
			await fixture.store.outbox!('bob', (state) => {
				state.entries.push(sent, queued)
			})
			await fixture.store.write('alice', key('alice'), JSON.stringify([{ _id: 'saved-alice' }]))
			let token!: (value: string) => void
			let confirmed = false
			net.client.setAuth(
				() =>
					new Promise<string>((resolve) => {
						token = resolve
					}),
				(value) => {
					confirmed = value
				},
			)
			const declaration = {
				id: 'private',
				query,
				mutations: {
					write: {
						mutation,
						landed: (_args: {}, rows: readonly { _id: string }[]) =>
							rows.some((row) => row._id === 'alice' || row._id === 'bob'),
					},
				},
			}
			const disk = [
				vi.spyOn(fixture.store, 'read'),
				vi.spyOn(fixture.store, 'write'),
				vi.spyOn(fixture.store, 'outbox'),
				vi.spyOn(fixture.store, 'pending'),
			]
			let kit = createKit({ client: net.client, adapter: fixture.store, scope: null })
			let rows = kit.collection(declaration)
			let derived = createLiveQueryCollection((q) => q.from({ row: rows }))
			let dependent = derived.subscribeChanges(() => {})
			try {
				await rows.preload()
				await derived.preload()
				expect(rows.toArray.map((row) => row._id)).toEqual(['alice']) // Native UI cache is explicitly allowed.
				expect(derived.toArray.map((row) => row._id)).toEqual(['alice'])
				await expect(rows.mutations.write({})).rejects.toThrow('viewer is not confirmed')
				await rows.utils.resumeWrites()
				await rows.utils.flushWrites()
				for (const operation of disk) {
					expect(operation).not.toHaveBeenCalled()
					operation.mockRestore()
				}
				expect(await fixture.store.pending('bob')).toContain(refusal)
				expect(await fixture.store.outbox!('bob', (state) => state.entries.length)).toBe(2)
				expect(await fixture.store.read('alice', key('alice'))).toBe(
					JSON.stringify([{ _id: 'saved-alice' }]),
				)
				expect(await fixture.store.entries('bob')).toEqual([])
				expect(net.mutations()).toHaveLength(0)
				expect(confirmed).toBe(false)
				token('fixture-token')
				await tick()
				net.transition(id, 'success', [{ _id: 'bob' }])
				await expect.poll(() => confirmed).toBe(true)
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close()
				kit = createKit({ client: net.client, adapter: fixture.store, scope: 'bob' })
				rows = kit.collection(declaration)
				derived = createLiveQueryCollection((q) => q.from({ row: rows }))
				dependent = derived.subscribeChanges(() => {})
				void rows.preload()
				await expect(rows.utils.awaitSync()).rejects.toThrow()
				expect(rows.toArray).toEqual([])
				expect(await fixture.store.pending('bob')).toContain(refusal)
				net.transition(id, 'success', [{ _id: 'bob' }])
				await rows.utils.awaitSync()
				await derived.preload()
				await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['bob'])
				await expect.poll(() => derived.toArray.map((row) => row._id)).toEqual(['bob'])
				await expect.poll(() => fixture.store.pending('bob')).not.toContain(refusal)
				await expect.poll(() => net.mutations().length).toBe(1)
				net.rejectMutation() // The queued command reached the real SDK only after confirmation.
				await expect
					.poll(() => fixture.store.outbox!('bob', (state) => state.entries.length))
					.toBe(0)
				await expect
					.poll(() => fixture.store.read('bob', key('bob')))
					.toBe(JSON.stringify([{ _id: 'bob' }]))
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close()
				confirmed = false
				net.client.setAuth(
					() =>
						new Promise<string>((resolve) => {
							token = resolve
						}),
					(value) => {
						confirmed = value
					},
				)
				kit = createKit({ client: net.client, adapter: fixture.store, scope: null })
				rows = kit.collection(declaration)
				derived = createLiveQueryCollection((q) => q.from({ row: rows }))
				dependent = derived.subscribeChanges(() => {})
				await rows.preload()
				await derived.preload()
				expect(rows.toArray.map((row) => row._id)).toEqual(['bob'])
				expect(derived.toArray.map((row) => row._id)).toEqual(['bob'])
				expect(await fixture.store.read('bob', key('bob'))).toBe(JSON.stringify([{ _id: 'bob' }]))
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close()
				expect(confirmed).toBe(false)
				token('fixture-carol-token')
				await tick()
				net.transition(id, 'success', [{ _id: 'carol' }])
				await expect.poll(() => confirmed).toBe(true)
				kit = createKit({ client: net.client, adapter: fixture.store, scope: 'carol' })
				rows = kit.collection(declaration)
				derived = createLiveQueryCollection((q) => q.from({ row: rows }))
				dependent = derived.subscribeChanges(() => {})
				await rows.preload()
				await derived.preload()
				expect(rows.toArray.map((row) => row._id)).toEqual(['carol'])
				expect(derived.toArray.map((row) => row._id)).toEqual(['carol'])
				expect(await fixture.store.read('bob', key('bob'))).toBe(JSON.stringify([{ _id: 'bob' }]))
			} finally {
				for (const operation of disk) operation.mockRestore()
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close()
				stop()
				await net.client.close()
				await fixture.cleanup()
			}
		},
	)

test('testKit can express a pending viewer and has no native mutation attempts', async () => {
	const f = testKit({
		scope: null,
		queries: { rows: query },
		results: { rows: [{ _id: 'live' }] },
		mutations: { write: mutation },
		handlers: { write: () => null },
	})
	try {
		const rows = f.collection({ id: 'rows', query, mutations: { write: mutation } })
		await rows.preload()
		expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
		await expect(rows.mutations.write({})).rejects.toThrow('viewer is not confirmed')
		expect(f.mutationCalls('write')).toEqual([])
	} finally {
		await f.close()
	}
})
