// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { defineSchema, defineTable, mutationGeneric, makeFunctionReference } from 'convex/server'
import { v } from 'convex/values'
import {
	syncEngineTable,
	syncEngineMutation,
	SYNC_ENGINE_TABLE,
	cleanupSyncEngine,
} from '../src/sync/server'
import { kCustomMutation } from '../src/registration'
import { NoOp } from 'convex-helpers/server/customFunctions'

const schema = defineSchema({
	[SYNC_ENGINE_TABLE]: syncEngineTable(),
	counts: defineTable({ count: v.number() }),
})
let calls = 0
const increment = syncEngineMutation(mutationGeneric)({
	args: { id: v.id('counts') },
	returns: v.number(),
	handler: async (ctx, args) => {
		calls++
		const row = await ctx.db.get(args.id)
		await ctx.db.patch(args.id, { count: row!.count + 1 })
		return row!.count + 1
	},
})
const authenticated = kCustomMutation(mutationGeneric, {
	...NoOp,
	input: async (ctx) => {
		if (!(await ctx.auth.getUserIdentity())) throw new Error('Unauthenticated')
		return { ctx: { permitted: true }, args: {} }
	},
})
const composed = syncEngineMutation(authenticated)({
	args: { value: v.number() },
	returns: v.number(),
	handler: async (ctx, args) => (ctx.permitted ? args.value : 0),
})
function backend() {
	return convexTest(schema, {
		'./_generated/api.ts': async () => ({}),
		'./engine.ts': async () => ({ increment, composed }),
	})
}
const incrementRef = makeFunctionReference<
	'mutation',
	{ id: string; _sync?: { clientId: string; seq: number } },
	number
>('engine:increment')

test('same sequence increments once; subject owns its own client row and no envelope is unchanged', async () => {
	calls = 0
	const db = backend(),
		alice = db.withIdentity({ subject: 'Alice' }),
		bob = db.withIdentity({ subject: 'Bob' })
	const id = await db.run((ctx) => ctx.db.insert('counts', { count: 0 }))
	const args = { id, _sync: { clientId: 'device', seq: 1 } }
	expect(await alice.mutation(incrementRef, args)).toBe(1)
	await expect(alice.mutation(incrementRef, args)).rejects.toThrow('already-applied')
	expect(calls).toBe(1)
	expect(await bob.mutation(incrementRef, args)).toBe(2)
	expect(await alice.mutation(incrementRef, { id })).toBe(3)
	await expect(db.mutation(incrementRef, args)).rejects.toThrow('authenticated')
	await expect(
		alice.mutation(incrementRef, { id, _sync: { clientId: 'device', seq: -1 } }),
	).rejects.toThrow('positive safe integer')
	expect(await alice.mutation(incrementRef, { id, _sync: { clientId: 'device', seq: 3 } })).toBe(4)
	await expect(
		alice.mutation(incrementRef, { id, _sync: { clientId: 'device', seq: 2 } }),
	).rejects.toThrow('already-applied')
	const rows = await db.run((ctx) => ctx.db.query(SYNC_ENGINE_TABLE).collect())
	expect(rows.map((r) => [r.subject, r.lastSeq]).sort()).toEqual([
		['Alice', 3],
		['Bob', 1],
	])
})

test('wrapper preserves the auth builder and cleanup is bounded by age', async () => {
	const db = backend()
	const ref = makeFunctionReference<
		'mutation',
		{ value: number; _sync?: { clientId: string; seq: number } },
		number
	>('engine:composed')
	await expect(db.mutation(ref, { value: 4 })).rejects.toThrow('Unauthenticated')
	expect(
		await db
			.withIdentity({ subject: 'Alice' })
			.mutation(ref, { value: 4, _sync: { clientId: 'device', seq: 1 } }),
	).toBe(4)
	await db.run((ctx) =>
		ctx.db.insert(SYNC_ENGINE_TABLE, { subject: 'old', clientId: 'old', lastSeq: 1, updatedAt: 0 }),
	)
	expect(await db.run((ctx) => cleanupSyncEngine(ctx, { olderThan: 1, limit: 10 }))).toBe(1)
	expect(
		(await db.run((ctx) => ctx.db.query(SYNC_ENGINE_TABLE).collect())).map((r) => r.subject),
	).toEqual(['Alice'])
})

import { kitCollection, type KitClient } from '../src/sync'
import { queryGeneric } from 'convex/server'
import { transport } from './fixture-sync/transport'
import { testStorage } from './fixture-sync/stores'
const list = queryGeneric({ args: {}, handler: (ctx) => ctx.db.query('counts').collect() })
const listRef = makeFunctionReference<'query', {}, { _id: string; count: number }[]>('engine:list')
// Crash recovery crosses a real reopen: each outcome runs once on a reopening adapter.
for (const [kind, landed] of [
	['node', true],
	['indexeddb', false],
] as const)
	test(`${kind}: server ledger crash sent ${landed ? 'landed skips' : 'lost applies'} increment once`, async () => {
		const storage = await testStorage(kind)
		const db = convexTest(schema, {
			'./_generated/api.ts': async () => ({}),
			'./engine.ts': async () => ({ increment, list }),
		})
		const reader = db.withIdentity({ subject: 'Alice' })
		const id = await db.run((ctx) => ctx.db.insert('counts', { count: 0 }))
		let sent = false
		const net = transport(reader)
		const crashing: KitClient = {
			...net.client,
			mutation: async (_ref, args) => {
				if (landed) {
					// SAFETY: the test client dispatches the same native references and wire args.
					await (reader.mutation as NonNullable<KitClient['mutation']>)(_ref, args)
				}
				sent = true
				return new Promise(() => {})
			},
		}
		const options = {
			id: 'counts',
			query: listRef,
			scope: 'Alice',
			serverLedger: true,
			mutations: { increment: incrementRef },
		}
		const c = kitCollection({ ...options, client: crashing, adapter: storage.store })
		await c.preload()
		await c.utils.awaitSync()
		void c.mutations.increment({ id }).catch(() => {})
		await expect.poll(() => sent).toBe(true)
		await c.utils.close()
		await storage.store.outbox!('Alice', (state) => {
			for (const e of state.entries) e.leaseUntil = 0
		})
		await storage.reopen()
		// SAFETY: convex-test executes the native references and args supplied by the client.
		const mutation = reader.mutation as NonNullable<KitClient['mutation']>
		const resumed = kitCollection({
			...options,
			adapter: storage.store,
			client: { ...transport(reader).client, mutation },
		})
		await resumed.preload()
		await resumed.utils.flushWrites()
		expect(resumed.utils.getWriteState().pendingCount).toBe(0)
		expect(await db.run((ctx) => ctx.db.get(id))).toMatchObject({ count: 1 })
		await resumed.utils.close()
		await storage.cleanup()
	})

for (const kind of ['memory'] as const)
	test(`${kind}: server ledger serialises sequences across peer collections`, async () => {
		const storage = await testStorage(kind),
			db = convexTest(schema, {
				'./_generated/api.ts': async () => ({}),
				'./engine.ts': async () => ({ increment, list }),
			}),
			reader = db.withIdentity({ subject: 'Alice' })
		const id = await db.run((ctx) => ctx.db.insert('counts', { count: 0 }))
		let release!: () => void,
			firstSent = false,
			secondSent = false
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const base = {
			query: listRef,
			scope: 'Alice',
			serverLedger: true,
			adapter: storage.store,
			mutations: { increment: incrementRef },
			writes: { retryMs: 1 },
		}
		const a = kitCollection({
			...base,
			id: 'a',
			client: {
				...transport(reader).client,
				// SAFETY: the fixture gates only native transport delivery, preserving references and args.
				mutation: (async (ref, args) => {
					firstSent = true
					await gate
					// SAFETY: convex-test executes native mutation references and args.
					return (reader.mutation as NonNullable<KitClient['mutation']>)(ref, args)
				}) as NonNullable<KitClient['mutation']>,
			},
		})
		await a.preload()
		const first = a.mutations.increment({ id })
		await expect.poll(() => firstSent).toBe(true)
		const b = kitCollection({
			...base,
			id: 'b',
			client: {
				...transport(reader).client,
				// SAFETY: the fixture gates only native transport delivery, preserving references and args.
				mutation: (async (ref, args) => {
					secondSent = true
					// SAFETY: convex-test executes native mutation references and args.
					return (reader.mutation as NonNullable<KitClient['mutation']>)(ref, args)
				}) as NonNullable<KitClient['mutation']>,
			},
		})
		await b.preload()
		const second = b.mutations.increment({ id })
		try {
			await new Promise((resolve) => setTimeout(resolve, 20))
			expect(secondSent).toBe(false)
		} finally {
			release()
			await Promise.all([first, second])
			await a.utils.close()
			await b.utils.close()
		}
		expect(await db.run((ctx) => ctx.db.get(id))).toMatchObject({ count: 2 })
		await storage.cleanup()
	})
