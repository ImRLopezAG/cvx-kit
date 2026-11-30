// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	defineTable,
	queryGeneric,
	mutationGeneric,
	makeFunctionReference,
	paginationOptsValidator,
} from 'convex/server'
import { v } from 'convex/values'
import { createLiveQueryCollection, eq } from '@tanstack/db'
import { kitCollection, memoryAdapter } from '../src/sync'
import { transport } from './fixture-sync/transport'

const schema = defineSchema({ contacts: defineTable({ name: v.string() }) })
export const list = queryGeneric({
	args: {},
	handler: async (ctx) => {
		if (!(await ctx.auth.getUserIdentity())) throw new Error('Access refused')
		return ctx.db.query('contacts').collect()
	},
})
export const pages = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) => ctx.db.query('contacts').paginate(args.paginationOpts),
})
export const rename = mutationGeneric({
	args: { id: v.id('contacts'), name: v.string() },
	handler: async (ctx, args) => {
		await ctx.db.patch(args.id, { name: args.name })
		return args.name
	},
})
export const detail = queryGeneric({
	args: { id: v.id('contacts') },
	handler: (ctx, args) => ctx.db.get(args.id),
})
const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('contacts:list')
function backend() {
	return convexTest(schema, {
		'./_generated/api.ts': async () => ({}),
		'./contacts.ts': async () => ({ list, pages, rename, detail }),
	})
}

test('ordinary auth query is a real local collection and restores before network', async () => {
	const db = backend()
	await db.run((ctx) => ctx.db.insert('contacts', { name: 'saved' }))
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	const adapter = memoryAdapter()
	const contacts = kitCollection({
		id: 'contacts',
		client: net.client,
		query,
		scope: 'Alice',
		adapter,
	})
	await contacts.preload()
	await contacts.utils.awaitSync()
	expect(contacts.toArray.map((row) => row.name)).toEqual(['saved'])
	const joined = createLiveQueryCollection((q) =>
		q.from({ c: contacts }).where(({ c }) => eq(c.name, 'saved')),
	)
	await joined.preload()
	expect(joined.toArray).toHaveLength(1)
	await joined.cleanup()
	await contacts.utils.close()
	const slow = transport(reader, true)
	const warm = kitCollection({
		id: 'contacts',
		client: slow.client,
		query,
		scope: 'Alice',
		adapter,
	})
	await warm.preload()
	expect(warm.toArray.map((row) => row.name)).toEqual(['saved'])
	expect(warm.utils.getState().status).toBe('historical')
	await db.run(async (ctx) => {
		for (const row of await ctx.db.query('contacts').collect()) await ctx.db.delete(row._id)
	})
	await slow.deliver()
	await warm.utils.awaitSync()
	expect(warm.toArray).toEqual([])
	expect(warm.utils.getState().status).toBe('live')
	await warm.utils.close()
})

import { testStorage, storageKinds } from './fixture-sync/stores'
for (const kind of storageKinds)
	test(`${kind}: saved rows before delivery, scope isolation and refusal clears storage`, async () => {
		const storage = await testStorage(kind)
		const db = backend()
		await db.run((ctx) => ctx.db.insert('contacts', { name: 'private' }))
		const reader = db.withIdentity({ subject: 'Alice' })
		const first = kitCollection({
			id: 'contacts',
			query,
			client: transport(reader).client,
			adapter: storage.store,
			scope: 'Alice',
		})
		await first.preload()
		await first.utils.awaitSync()
		await first.utils.close()
		await storage.reopen()
		const paused = transport(reader, true)
		const warm = kitCollection({
			id: 'contacts',
			query,
			client: paused.client,
			adapter: storage.store,
			scope: 'Alice',
		})
		await warm.preload()
		expect(warm.toArray[0].name).toBe('private')
		const otherNet = transport(reader, true)
		const other = kitCollection({
			id: 'contacts',
			query,
			client: otherNet.client,
			adapter: storage.store,
			scope: 'Bob',
		})
		void other.preload()
		await new Promise((r) => setTimeout(r, 5))
		expect(other.toArray).toEqual([])
		const refused = kitCollection({
			id: 'contacts',
			query,
			client: transport(db).client,
			adapter: storage.store,
			scope: 'Alice',
		})
		void refused.preload().catch(() => {})
		await expect(refused.utils.awaitSync()).rejects.toThrow('Access refused')
		expect(refused.toArray).toEqual([])
		await refused.utils.close()
		await warm.utils.close()
		await other.utils.close()
		const offline = kitCollection({
			id: 'contacts',
			query,
			client: transport(reader, true).client,
			adapter: storage.store,
			scope: 'Alice',
		})
		void offline.preload()
		await new Promise((r) => setTimeout(r, 5))
		expect(offline.toArray).toEqual([])
		await offline.utils.close()
		await storage.cleanup()
	})

test('paginated native query accumulates real pages in one collection', async () => {
	const db = backend()
	for (const name of ['a', 'b', 'c', 'd', 'e'])
		await db.run((ctx) => ctx.db.insert('contacts', { name }))
	const ref = makeFunctionReference<
		'query',
		{ paginationOpts: { cursor: string | null; numItems: number } },
		{ page: { _id: string; name: string }[]; continueCursor: string; isDone: boolean }
	>('contacts:pages')
	const contacts = kitCollection({
		id: 'pages',
		client: transport(db).watchClient,
		query: ref,
		pageSize: 2,
		scope: 'public',
	})
	await contacts.preload()
	await contacts.utils.awaitSync()
	expect(contacts.toArray.map((r) => r.name)).toEqual(['a', 'b'])
	await contacts.loadMore()
	expect(contacts.toArray.map((r) => r.name)).toEqual(['a', 'b', 'c', 'd'])
	await contacts.loadMore()
	expect(contacts.toArray.map((r) => r.name)).toEqual(['a', 'b', 'c', 'd', 'e'])
	expect(contacts.utils.getState().hasMore).toBe(false)
	await contacts.utils.close()
})
