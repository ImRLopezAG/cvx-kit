// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { recheckClient } from '../src/sync/client'
import { refusalIdentity } from '../src/sync/refusal'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

type Row = { _id: string; text: string }
const query = makeFunctionReference<'query', {}, Row[]>('fencing:rows')
const other = makeFunctionReference<'query', {}, Row[]>('fencing:other')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('fencing:pages')
const mutation = makeFunctionReference<'mutation', {}, null>('fencing:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const page = (text: string, last: boolean) => ({
	page: [{ _id: last ? 'second' : 'first', text }],
	continueCursor: last ? 'done' : 'middle',
	isDone: last,
})

// These anonymous sessions exercise real SDK caches and callbacks, with only the wire controlled.
// The SDK caches differ (onUpdate vs watchQuery), so the core fence runs on both; the page and
// overlay cases take one SDK each.
for (const sdk of ['simple', 'react'] as const) {
	test(`${sdk}: peer refusal fences cached success through rechecks and connection callbacks`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter(),
			channel = createMemoryInvalidationChannel(),
			scope = 'cached-refusal'
		const kit = createKit({ auth: false, client: net.client, adapter, channel, scope })
		const rows = kit.collection({ id: 'rows', query })
		const unrelated = kit.collection({ id: 'other', query: other })
		const identity = refusalIdentity(scope, 'fencing:rows', {})
		try {
			const ready = rows.preload(),
				otherReady = unrelated.preload()
			net.open()
			const [id, otherId] = net.adds().map((add) => add.queryId)
			net.transition(id!, 'success', [{ _id: 'old', text: 'private-cached' }])
			net.transition(otherId!, 'success', [])
			await Promise.all([ready, otherReady])
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row.text)).toEqual(['private-cached'])

			channel.publish({ scope, origin: 'refusing-peer', kind: 'invalidate', identity })
			expect(rows.toArray).toEqual([])
			recheckClient(net.client)
			await tick()
			expect(rows.toArray).toEqual([])
			net.transition(otherId!, 'success', [{ _id: 'other', text: 'unrelated' }])
			await tick()
			expect(rows.toArray).toEqual([])
			expect(await adapter.pending(scope)).toContain(identity)
			// Equal rows from a genuinely new answer must recover on the same connection too.
			net.transition(id!, 'success', [{ _id: 'old', text: 'private-cached' }])
			await expect.poll(() => rows.toArray.map((row) => row.text)).toEqual(['private-cached'])
			await rows.utils.awaitSync()
			expect(await adapter.pending(scope)).not.toContain(identity)
			channel.publish({ scope, origin: 'refusing-peer', kind: 'invalidate', identity })
			expect(rows.toArray).toEqual([])
			net.disconnect()
			await tick()
			expect(rows.toArray).toEqual([])
			await net.reconnect()
			// Reconnect re-registers both queries; complete the unrelated query first.
			net.transition(otherId!, 'success', [{ _id: 'other', text: 'reconnected' }])
			await tick()
			expect(rows.toArray).toEqual([])
			expect(await adapter.pending(scope)).toContain(identity)

			// A new same-query answer may contain the same rows; evidence must distinguish it.
			net.transition(id!, 'success', [{ _id: 'old', text: 'private-cached' }])
			await expect.poll(() => rows.toArray.map((row) => row.text)).toEqual(['private-cached'])
			await rows.utils.awaitSync()
			expect(await adapter.pending(scope)).not.toContain(identity)
		} finally {
			await kit.close()
			await net.client.close()
		}
	})

	if (sdk === 'simple')
		test(`${sdk}: multi-page refusal requires fresh answers for every range`, async () => {
			const net = nativeClient(sdk),
				adapter = memoryAdapter()
			const kit = createKit({ auth: false, client: net.client, adapter, scope: 'page-refusal' })
			const rows = kit.collection({ id: 'rows', query: pages, pageSize: 1 })
			try {
				const ready = rows.preload()
				net.open()
				net.transition(net.adds()[0]!.queryId, 'success', page('old-first', false))
				await ready
				const loaded = rows.loadMore()
				await expect.poll(() => net.adds().length).toBe(3)
				const first = net.adds().findLast((add) => add.args[0]?.paginationOpts?.cursor === null)!
				const second = net.adds().find((add) => add.args[0]?.paginationOpts?.cursor === 'middle')!
				net.transition(first.queryId, 'success', page('old-first', false))
				net.transition(second.queryId, 'success', page('old-second', true))
				await loaded
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row.text)).toEqual(['old-first', 'old-second'])

				net.transition(first.queryId, 'failure')
				await expect.poll(() => rows.toArray).toEqual([])
				net.transition(first.queryId, 'success', page('fresh-first', false))
				await tick()
				recheckClient(net.client)
				await tick()
				expect(rows.toArray).toEqual([])
				// A later refusal invalidates even a range refreshed after the first refusal.
				net.transition(second.queryId, 'failure')
				await tick()
				net.transition(second.queryId, 'success', page('fresh-second', true))
				await tick()
				expect.soft(rows.toArray).toEqual([])
				net.transition(first.queryId, 'success', page('newest-first', false))
				await expect
					.poll(() => rows.toArray.map((row) => row.text))
					.toEqual(['newest-first', 'fresh-second'])
				await rows.utils.awaitSync()
			} finally {
				await kit.close()
				await net.client.close()
			}
		})

	if (sdk === 'react')
		test(`${sdk}: optimistic callbacks cannot recover a refusal while a native mutation is outstanding`, async () => {
			const net = nativeClient(sdk),
				adapter = memoryAdapter(),
				channel = createMemoryInvalidationChannel(),
				scope = 'overlay-refusal'
			const kit = createKit({ auth: false, client: net.client, adapter, channel, scope })
			const rows = kit.collection({ id: 'rows', query })
			const identity = refusalIdentity(scope, 'fencing:rows', {})
			try {
				const ready = rows.preload()
				net.open()
				const id = net.adds()[0]!.queryId
				net.transition(id, 'success', [{ _id: 'row', text: 'private-cached' }])
				await ready
				await rows.utils.awaitSync()
				channel.publish({ scope, origin: 'refusing-peer', kind: 'invalidate', identity })
				expect(rows.toArray).toEqual([])
				void net.client
					.mutation(
						mutation,
						{},
						{
							optimisticUpdate(store) {
								store.setQuery(query, {}, [{ _id: 'row', text: 'local-overlay' }])
							},
						},
					)
					.catch(() => {})
				await expect.poll(() => net.mutations().length).toBe(1)
				await tick()
				expect(net.client.connectionState().hasInflightRequests).toBe(true)
				expect(rows.toArray).toEqual([])
				recheckClient(net.client)
				await tick()
				expect(rows.toArray).toEqual([])
				expect(await adapter.pending(scope)).toContain(identity)

				// Even a fresh base must not authorize publication of the still-active overlay.
				net.transition(id, 'success', [{ _id: 'row', text: 'fresh-server' }])
				await tick()
				expect(rows.toArray).toEqual([])
				expect(await adapter.pending(scope)).toContain(identity)
				net.rejectMutation()
				await expect.poll(() => rows.toArray.map((row) => row.text)).toEqual(['fresh-server'])
				await rows.utils.awaitSync()
				expect(await adapter.pending(scope)).not.toContain(identity)
			} finally {
				await kit.close()
				await net.client.close()
			}
		})
}

// Reopening must not turn a native cache replay into a post-refusal server receipt.
// Every path once (paginated twice), with SDK and adapter rotated so each adapter keeps its
// durable refusal marker under one row.
for (const [sdk, kind, path] of [
	['simple', 'indexeddb', 'scope'],
	['react', 'node', 'replacement'],
	['simple', 'expo', 'paginated'],
	['react', 'memory', 'paginated'],
] as const)
	test(`${sdk}/${kind}: ${path} keeps a durable refusal across native cache replay`, async () => {
		const storage = await testStorage(kind),
			net = nativeClient(sdk)
		const scope = 'reopen-refusal',
			channel = createMemoryInvalidationChannel()
		const identity = refusalIdentity(
			scope,
			path === 'paginated' ? 'fencing:pages' : 'fencing:rows',
			{},
		)
		const value =
			path === 'paginated'
				? page('private-cached', true)
				: [{ _id: 'first', text: 'private-cached' }]
		const ref = makeFunctionReference<
			'query',
			{ paginationOpts?: { cursor: string | null; numItems: number } },
			Row[] | { page: Row[]; continueCursor: string; isDone: boolean }
		>(path === 'paginated' ? 'fencing:pages' : 'fencing:rows')
		const input =
			path === 'paginated' ? { paginationOpts: { cursor: null, numItems: 1, id: 991 } } : {}
		// A separate native consumer keeps the SDK query/cache alive through kit teardown.
		const off =
			'onUpdate' in net.client
				? net.client.onUpdate(
						ref,
						input,
						() => {},
						() => {},
					)
				: net.client.watchQuery(ref, input).onUpdate(() => {})
		let kit = createKit({ client: net.client, adapter: storage.store, channel, scope })
		let rows =
			path === 'paginated'
				? kit.collection({ id: 'rows', query: pages, pageSize: 1 })
				: kit.collection({ id: 'rows', query })
		try {
			const ready = rows.preload()
			net.open()
			net.client.setAuth(
				async () => 'viewer-A',
				() => {},
			)
			await new Promise((resolve) => setTimeout(resolve, 20))
			for (const add of net.adds()) net.transition(add.queryId, 'success', value)
			await ready
			await rows.utils.awaitSync()
			await expect.poll(async () => (await storage.store.entries(scope)).length).toBe(1)
			// Preserve the actual kit pagination query too, independently of the kit's subscription.
			const add = net.adds().at(-1)!
			const retain =
				'onUpdate' in net.client
					? net.client.onUpdate(
							ref,
							add.args[0]!,
							() => {},
							() => {},
						)
					: net.client.watchQuery(ref, add.args[0]!).onUpdate(() => {})
			try {
				channel.publish({ scope, origin: 'refusing-peer', kind: 'invalidate', identity })
				await expect.poll(() => rows.toArray).toEqual([])
				await expect.poll(async () => storage.store.pending(scope)).toContain(identity)
				await expect.poll(async () => storage.store.entries(scope)).toEqual([])
				if (path === 'scope' || path === 'paginated') {
					await kit.setScope(null)
					await kit.setScope(scope)
				} else {
					await kit.close()

					kit = createKit({ client: net.client, adapter: storage.store, channel, scope })
					rows = kit.collection({ id: 'rows', query })
					void rows.preload().catch(() => {})
				}
				recheckClient(net.client)
				await new Promise((resolve) => setTimeout(resolve, 60))
				expect.soft(rows.toArray).toEqual([])
				expect.soft(await storage.store.entries(scope)).toEqual([])
				expect.soft(await storage.store.pending(scope)).toContain(identity)
				expect.soft(rows.utils.getState()).toMatchObject({
					status: 'error',
					error: { code: 'QUERY_REFUSED', message: expect.stringMatching(/refused/i) },
				})
				await expect(rows.utils.awaitSync()).rejects.toMatchObject({
					code: 'QUERY_REFUSED',
					message: expect.stringMatching(/refused/i),
				})
				for (const latest of net.adds()) net.transition(latest.queryId, 'success', value)
				await expect.poll(() => rows.toArray.map((row) => row.text)).toEqual(['private-cached'])
				await rows.utils.awaitSync()
				expect(await storage.store.pending(scope)).not.toContain(identity)
			} finally {
				retain()
			}
		} finally {
			await kit.close()
			off()
			await net.client.close()
			await storage.cleanup()
		}
	})

// Reopen only reloads the two file-backed adapters (memory and the expo shim keep one handle).
for (const [sdk, kind] of [
	['simple', 'node'],
	['react', 'indexeddb'],
] as const)
	test(`${sdk}/${kind}: a reload marker rejects an SDK cache populated before kit open`, async () => {
		const storage = await testStorage(kind),
			net = nativeClient(sdk),
			scope = 'reload-marker'
		const identity = refusalIdentity(scope, 'fencing:rows', {})
		await storage.store.mark(scope, identity)
		await storage.reopen()
		const off =
			'onUpdate' in net.client
				? net.client.onUpdate(
						query,
						{},
						() => {},
						() => {},
					)
				: net.client.watchQuery(query, {}).onUpdate(() => {})
		net.open()
		net.client.setAuth(
			async () => 'viewer-A',
			() => {},
		)
		await new Promise((resolve) => setTimeout(resolve, 20))
		const id = net.adds()[0]!.queryId
		net.transition(id, 'success', [{ _id: 'old', text: 'private-cached' }])
		await new Promise((resolve) => setTimeout(resolve, 20))
		const kit = createKit({ client: net.client, adapter: storage.store, scope })
		const rows = kit.collection({ id: 'rows', query })
		try {
			void rows.preload().catch(() => {})
			await new Promise((resolve) => setTimeout(resolve, 60))
			expect(rows.toArray).toEqual([])
			expect(await storage.store.entries(scope)).toEqual([])
			expect(await storage.store.pending(scope)).toContain(identity)
			expect.soft(rows.utils.getState()).toMatchObject({
				status: 'error',
				error: { code: 'QUERY_REFUSED', message: expect.stringMatching(/refused/i) },
			})
			await expect(rows.utils.awaitSync()).rejects.toMatchObject({ code: 'QUERY_REFUSED' })
			net.transition(id, 'success', [{ _id: 'old', text: 'private-cached' }])
			await expect.poll(() => rows.toArray.map((row) => row.text)).toEqual(['private-cached'])
			await rows.utils.awaitSync()
			expect(await storage.store.pending(scope)).not.toContain(identity)
		} finally {
			await kit.close()
			off()
			await net.client.close()
			await storage.cleanup()
		}
	})
