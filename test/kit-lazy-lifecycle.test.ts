// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', { id: number }, { _id: string }[]>('lazy:rows')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

for (const sdk of ['simple', 'react'] as const) {
	test(`${sdk}: five unused declarations stay idle across open and scope replacement`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, scope: null, auth: false })
		const collections = Array.from({ length: 5 }, (_, id) =>
			kit.collection({ id: `rows-${id}`, query, args: { id } }),
		)
		try {
			net.open()
			await pause()
			expect(net.adds()).toHaveLength(0)
			await kit.setScope('A')
			await pause()
			expect(net.adds()).toHaveLength(0)
			await kit.setScope('B')
			await pause()
			expect(net.adds()).toHaveLength(0)
			// Snapshot reads intentionally do not preload, matching TanStack DB.
			for (const rows of collections) {
				expect(rows.size).toBe(0)
				expect(rows.toArray).toEqual([])
			}
			expect(net.adds()).toHaveLength(0)
			const loading = collections[0]!.preload()
			expect(net.adds()).toHaveLength(1)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'used' }])
			await loading
			await collections[0]!.utils.awaitSync()
			expect(collections[0]!.toArray.map((row) => row._id)).toEqual(['used'])
			expect(net.adds()).toHaveLength(1)
			await kit.setScope('C')
			// A live native query is retained across the scope handoff.
			expect(net.adds()).toHaveLength(1)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'new-scope' }])
			await collections[0]!.utils.awaitSync()
			expect(collections[0]!.toArray.map((row) => row._id)).toEqual(['new-scope'])
		} finally {
			await kit.close()
			await net.client.close()
		}
	})

	test(`${sdk}: confirmation reopens only the used declaration`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write(
			'A',
			JSON.stringify([1, 'A', 'collection', 'lazy:rows', 'rows-0', null, '', '{"id":0}', true]),
			'[{"_id":"saved"}]',
		)
		const confirmations: boolean[] = []
		const kit = createKit({
			client: net.client,
			scope: 'A',
			adapter,
			beforeScope: async (_scope, { confirmed }) => {
				confirmations.push(confirmed)
			},
		})
		const collections = Array.from({ length: 5 }, (_, id) =>
			kit.collection({ id: `rows-${id}`, query, args: { id } }),
		)
		try {
			await collections[0]!.preload()
			net.open()
			await pause()
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await pause()
			expect(net.adds()).toHaveLength(1)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'live' }])
			await expect.poll(() => confirmations.includes(true)).toBe(true)
			await kit.setScope('A')
			await collections[0]!.utils.awaitSync()
			expect(collections[0]!.toArray.map((row) => row._id)).toEqual(['live'])
			expect(net.adds()).toHaveLength(1)
			expect(net.removes()).toHaveLength(0)
			for (const rows of collections.slice(1)) expect(rows.status).toBe('idle')
		} finally {
			await kit.close()
			await net.client.close()
		}
	})

	for (const owner of ['standalone', 'kit'] as const)
		test(`${sdk}: ${owner} unsubscribe uses configured GC and can reactivate`, async () => {
			const net = nativeClient(sdk)
			const kit = createKit({ client: net.client, scope: 'gc', auth: false })
			const declaration = { id: 'rows', query, args: { id: 0 }, gcTime: 10 }
			const rows =
				owner === 'kit'
					? kit.collection(declaration)
					: kitCollection({
							client: net.client,
							scope: 'gc',
							auth: false,
							...declaration,
						})
			let subscription = rows.subscribeChanges(() => {})
			try {
				net.open()
				expect(net.adds()).toHaveLength(1)
				net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'first' }])
				await rows.utils.awaitSync()
				subscription.unsubscribe()
				await expect.poll(() => net.removes().length).toBe(1)
				if (owner === 'kit') {
					await kit.setScope('new-gc-scope')
					expect(net.adds()).toHaveLength(1)
				}
				subscription = rows.subscribeChanges(() => {})
				expect(net.adds()).toHaveLength(2)
				net.transition(net.adds()[1]!.queryId, 'success', [{ _id: 'first' }])
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row._id)).toEqual(['first'])
			} finally {
				subscription.unsubscribe()
				await rows.utils.close()
				await kit.close()
				await net.client.close()
			}
		})
}
