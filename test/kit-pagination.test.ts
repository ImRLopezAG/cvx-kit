// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	queryGeneric,
	makeFunctionReference,
	paginationOptsValidator,
} from 'convex/server'
import { kitCollection } from '../src/sync'
import { transport } from './fixture-sync/transport'
import { testStorage } from './fixture-sync/stores'
import { k } from '../src/k'
import { kTable } from '../src/table'
import { defineRelations } from '../src/relations-public'
import { createQueryEngine } from '../src/querying'
import { managed, cursor } from './fixture-querying/scalar'
const contacts = kTable('contacts', { name: k.string() }, { publicFields: ['name'] })
const schema = defineSchema({ contacts: contacts.table.index('by_name', ['name']) })
const relations = defineRelations({ contacts }, () => ({}))
const engine = createQueryEngine({ schema, relations, cursor })
const tinyEngine = createQueryEngine({ schema, relations, cursor, budgets: { readOperations: 3 } })
const limitedEngine = createQueryEngine({
	schema,
	relations,
	cursor,
	budgets: { readOperations: 6 },
})
const native = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) =>
		ctx.db
			.query('contacts')
			.withIndex('by_name')
			.paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, 75) }),
})
const kit = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) =>
		engine(managed(ctx.db)).contacts.paginate({
			...args.paginationOpts,
			numItems: Math.min(args.paginationOpts.numItems, 75),
		}),
})
const split = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) => limitedEngine(managed(ctx.db)).contacts.paginate(args.paginationOpts),
})
const tiny = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) => tinyEngine(managed(ctx.db)).contacts.paginate(args.paginationOpts),
})
type Row = { _id: string; name: string }
const ref = (name: string) =>
	makeFunctionReference<
		'query',
		{ paginationOpts: { cursor: string | null; numItems: number } },
		{ page: Row[]; continueCursor: string; isDone: boolean }
	>('contacts:' + name)
function backend() {
	return convexTest(schema, {
		'./_generated/api.ts': async () => ({}),
		'./contacts.ts': async () => ({ native, kit, split, tiny }),
	})
}
for (const name of ['native', 'kit'])
	test(`${name}: fixed cursor pages reach 300 clamped rows`, async () => {
		const db = backend()
		await db.run(async (ctx) => {
			for (let i = 0; i < 300; i++)
				await ctx.db.insert('contacts', { name: String(i).padStart(3, '0') })
		})
		const net = transport(db),
			c = kitCollection({
				id: 'pages',
				query: ref(name),
				pageSize: 100,
				client: net.client,
				scope: 'public',
			})
		try {
			await c.preload()
			await c.utils.awaitSync()
			expect(c.toArray).toHaveLength(75)
			for (let i = 0; i < 3; i++) await c.loadMore()
			expect(c.toArray).toHaveLength(300)
			expect(new Set(c.toArray.map((r) => r._id)).size).toBe(300)
			if (name === 'kit') await c.loadMore() // An exactly full sealed engine page needs an empty successor to prove exhaustion.
			expect(c.utils.getState().hasMore).toBe(false)
			expect(net.metrics().watches).toBe(name === 'kit' ? 5 : 4)
		} finally {
			await c.utils.close()
		}
	})
// Reopen reloads only the file-backed adapters.
for (const kind of ['node', 'indexeddb'] as const)
	test(`${kind}: every loaded page restores offline`, async () => {
		const storage = await testStorage(kind),
			db = backend()
		await db.run(async (ctx) => {
			for (let i = 0; i < 10; i++) await ctx.db.insert('contacts', { name: String(i) })
		})
		const options = {
			id: 'saved-pages',
			query: ref('native'),
			pageSize: 2,
			scope: 'public',
			adapter: storage.store,
		}
		const c = kitCollection({ ...options, client: transport(db).client })
		try {
			await c.preload()
			await c.utils.awaitSync()
			for (let i = 0; i < 3; i++) await c.loadMore()
			await c.utils.close()
			await storage.reopen()
			const net = transport(db, true),
				warm = kitCollection({ ...options, adapter: storage.store, client: net.client })
			const warmDependent = createLiveQueryCollection((q) => q.from({ row: warm }))
			const warmSubscription = warmDependent.subscribeChanges(() => {})
			await warm.preload()
			await warmDependent.preload()
			expect(warm.toArray).toHaveLength(8)
			expect(warmDependent.toArray).toHaveLength(8)
			expect(warm.utils.getState().hasMore).toBe(true)
			await net.deliver()
			await expect.poll(() => net.active()).toBe(4)
			warmSubscription.unsubscribe()
			await warmDependent.cleanup()
			await warm.utils.close()
			const eagerNet = transport(db),
				eager = kitCollection({ ...options, adapter: storage.store, client: eagerNet.client })
			const eagerDependent = createLiveQueryCollection((q) => q.from({ row: eager }))
			const eagerSubscription = eagerDependent.subscribeChanges(() => {})
			await eager.preload()
			await eagerDependent.preload()
			await expect.poll(() => eager.toArray.length).toBe(8)
			await expect.poll(() => eagerDependent.toArray.length).toBe(8)
			await expect.poll(() => eagerNet.active()).toBe(4)
			eagerSubscription.unsubscribe()
			await eagerDependent.cleanup()
			await eager.utils.close()
		} finally {
			await c.utils.close()
			await storage.cleanup()
		}
	})

test('four live pages retain their sealed range after an insertion in page two and predicted edit in page four', async () => {
	const db = backend()
	const ids = await db.run(async (ctx) => {
		const ids: string[] = []
		for (let i = 0; i < 300; i++)
			ids.push(await ctx.db.insert('contacts', { name: String(i).padStart(3, '0') }))
		return ids
	})
	const net = transport(db)
	let online = true
	const rename = makeFunctionReference<'mutation', { id: string; name: string }, null>(
		'contacts:rename',
	)
	const c = kitCollection({
		id: 'live-pages',
		query: ref('native'),
		pageSize: 75,
		client: {
			...net.client,
			// SAFETY: the offline test never invokes transport; every declared mutation returns null.
			mutation: (async () => null) as NonNullable<import('../src/sync').KitClient['mutation']>,
			connectionState: () => ({ isWebSocketConnected: online }),
		},
		scope: 'public',
		mutations: {
			rename: {
				mutation: rename,
				optimistic: (args, tx) =>
					tx.update(args.id, (row) => {
						row.name = args.name
					}),
			},
		},
	})
	try {
		await c.preload()
		await c.utils.awaitSync()
		for (let i = 0; i < 3; i++) await c.loadMore()
		await db.run((ctx) => ctx.db.insert('contacts', { name: '100a' }))
		await net.deliver()
		await net.deliverLateUnbounded()
		expect(c.toArray).toHaveLength(301)
		expect(new Set(c.toArray.map((r) => r._id)).size).toBe(301)
		expect(c.toArray.map((r) => r.name)).toContain('299')
		online = false
		void c.mutations.rename({ id: ids[250], name: 'predicted' }).catch(() => {})
		await c.utils.flushWrites()
		await expect.poll(() => c.get(ids[250])?.name).toBe('predicted')
	} finally {
		await c.utils.close()
	}
})

for (const endpoint of ['split', 'tiny'])
	test(`${endpoint}: real kit engine SplitRequired completes bounded live children`, async () => {
		const db = backend()
		await db.run(async (ctx) => {
			for (let i = 0; i < 12; i++) await ctx.db.insert('contacts', { name: String(i) })
		})
		const net = transport(db),
			c = kitCollection({
				id: 'engine-split',
				query: ref('split'),
				pageSize: 8,
				client: net.client,
				scope: 'public',
			})
		try {
			await c.preload()
			await c.utils.awaitSync()
			expect(c.toArray.length).toBeGreaterThan(0)
			expect(net.responses().required).toBeGreaterThan(0)
			for (let i = 0; i < 12 && c.utils.getState().hasMore; i++) await c.loadMore()
			expect(c.toArray).toHaveLength(12)
			expect(new Set(c.toArray.map((r) => r._id)).size).toBe(12)
		} finally {
			await c.utils.close()
		}
	})
