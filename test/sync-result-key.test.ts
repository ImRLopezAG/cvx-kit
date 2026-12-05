// @vitest-environment node
/* oxlint-disable anti-slop/no-runtime-typeof -- These tests exercise the transport boundary for string and object results. */
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	defineTable,
	queryGeneric,
	mutationGeneric,
	makeFunctionReference,
	getFunctionName,
	paginationOptsValidator,
	type PaginationResult,
} from 'convex/server'
import { v } from 'convex/values'
import { kitCollection, type KitClient, type KitMutationOptions } from '../src/sync'
import { testStorage } from './fixture-sync/stores'
import { transport } from './fixture-sync/transport'

type Row = { _id: string; name: string }
const schema = defineSchema({ rows: defineTable({ name: v.string() }) })
export const list = queryGeneric({ args: {}, handler: (ctx) => ctx.db.query('rows').collect() })
export const pages = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) => ctx.db.query('rows').paginate(args.paginationOpts),
})
export const create = mutationGeneric({
	args: { name: v.string() },
	handler: async (ctx, args) => ({ id: await ctx.db.insert('rows', args) }),
})
const listRef = makeFunctionReference<'query', {}, Row[]>('rows:list')
const pagesRef = makeFunctionReference<
	'query',
	{ paginationOpts: { numItems: number; cursor: string | null } },
	PaginationResult<Row>
>('rows:pages')
const createRef = makeFunctionReference<'mutation', { name: string }, { id: string }>('rows:create')
const bareRef = makeFunctionReference<'mutation', { name: string }, string>('rows:create')

// The callback receives the declared mutation result, including custom envelopes.
const typedOptions: KitMutationOptions<typeof createRef, Row> = {
	mutation: createRef,
	key: (result) => {
		const id: string = result.id
		// @ts-expect-error The callback must not erase the mutation's return type.
		void result.missing
		return id
	},
}
void typedOptions

// Key swapping is engine logic; memory plus one asynchronous durable store check the cached bytes.
for (const kind of ['memory', 'indexeddb'] as const)
	for (const order of ['subscription-first', 'result-first'] as const)
		for (const bare of [false, true])
			test(`${kind}: ${order}, ${bare ? 'bare id' : 'object result'} swaps insert-then-update predictions across list and loaded pages`, async () => {
				const storage = await testStorage(kind)
				const db = convexTest(schema, {
					'./_generated/api.ts': async () => ({}),
					'./rows.ts': async () => ({ list, pages, create }),
				})
				for (const name of ['a', 'b', 'c']) await db.run((ctx) => ctx.db.insert('rows', { name }))
				const net = transport(db)
				let release!: () => void
				let executed!: () => void
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				const landed = new Promise<void>((resolve) => {
					executed = resolve
				})
				const client: KitClient = {
					...net.client,
					// SAFETY: convex-test implements the same typed query reference and argument protocol.
					query: db.query as NonNullable<KitClient['query']>,
					// SAFETY: the controlled transport only receives the declared create ref and args.
					mutation: (async (_ref, args) => {
						// SAFETY: create is the only mutation registered on this client.
						const result = await db.mutation(createRef, args as { name: string })
						executed()
						await gate
						return bare ? result.id : result
					}) as NonNullable<KitClient['mutation']>,
				}
				const paged = kitCollection({
					id: 'pages',
					client,
					scope: 'Alice',
					adapter: storage.store,
					query: pagesRef,
					pageSize: 2,
				})
				const rows = kitCollection({
					id: 'rows',
					client,
					scope: 'Alice',
					adapter: storage.store,
					query: listRef,
					mutations: {
						create: {
							mutation: bare ? bareRef : createRef,
							key: bare
								? undefined
								: (result: { id: string } | string) =>
										typeof result === 'string' ? result : result.id,
							optimistic: (args, tx) => {
								const row = { _id: tx.localId(), name: args.name }
								tx.insert(row)
								tx.in(paged).insert(row)
								tx.update(tx.localId(), (draft) => {
									draft.name = args.name
								})
								tx.in(paged).update(tx.localId(), (draft) => {
									draft.name = args.name
								})
							},
						},
					},
				})
				const observed: number[] = []
				const subscriptions = [rows, paged].map((source) =>
					source.subscribeChanges(() => {
						observed.push(source.toArray.filter((row) => row.name === 'new').length)
					}),
				)
				try {
					await Promise.all([rows.preload(), paged.preload()])
					await rows.utils.awaitSync()
					await paged.loadMore()
					const pending = rows.mutations.create({ name: 'new' })
					const local = rows.toArray.find((row) => row.name === 'new')!._id
					expect(local).toMatch(/^sync:local:/)
					await landed
					if (order === 'subscription-first') {
						await net.deliver()
						for (const source of [rows, paged])
							expect(source.toArray.filter((row) => row.name === 'new')).toHaveLength(1)
					}
					release()
					const result = await pending
					const real = typeof result === 'string' ? result : result.id
					await rows.utils.flushWrites()
					for (const source of [rows, paged]) {
						expect(
							source.toArray.filter((row) => row.name === 'new').map((row) => row._id),
						).toEqual([real])
						expect(source.utils.getRowKey({ _id: real })).toBe(local)
					}
					expect(observed).not.toContain(2)
					// Cached rows contain only server identities, never the speculative insert.
					for (const entry of await storage.store.entries('Alice')) {
						const saved = await storage.store.read('Alice', entry.key)
						expect(JSON.stringify(saved)).not.toContain(local)
					}
				} finally {
					release()
					for (const subscription of subscriptions) subscription.unsubscribe()
					await rows.utils.close()
					await paged.utils.close()
					await storage.cleanup()
				}
			})

for (const kind of ['memory'] as const)
	test(`${kind}: overlapping creates preserve the first confirmed row while the next result is pending`, async () => {
		const storage = await testStorage(kind)
		const db = convexTest(schema, {
			'./_generated/api.ts': async () => ({}),
			'./rows.ts': async () => ({ list, create }),
		})
		const net = transport(db)
		const gates = new Map<string, () => void>()
		const client: KitClient = {
			...net.client,
			// SAFETY: convex-test implements the same typed query reference and argument protocol.
			query: db.query as NonNullable<KitClient['query']>,
			// SAFETY: the controlled transport only receives the declared create ref and args.
			mutation: (async (_ref, args) => {
				// SAFETY: create is the only mutation registered on this client.
				const input = args as { name: string }
				const result = await db.mutation(createRef, input)
				await new Promise<void>((resolve) => {
					gates.set(input.name, resolve)
				})
				return result
			}) as NonNullable<KitClient['mutation']>,
		}
		const rows = kitCollection({
			id: 'overlap',
			client,
			scope: 'Alice',
			adapter: storage.store,
			query: listRef,
			mutations: {
				create: {
					mutation: createRef,
					key: (result) => result.id,
					optimistic: (args, tx) => tx.insert({ _id: tx.localId(), name: args.name }),
				},
			},
		})
		await rows.preload()
		await rows.utils.awaitSync()
		const first = rows.mutations.create({ name: 'first' })
		const second = rows.mutations.create({ name: 'second' })
		try {
			await expect.poll(() => gates.has('first')).toBe(true)
			gates.get('first')!()
			const result = await first
			expect(rows.toArray.map((row) => row.name).sort()).toEqual(['first', 'second'])
			await expect.poll(() => rows.get(result.id)?.name).toBe('first')
			await expect.poll(() => gates.has('second')).toBe(true)
			await net.deliver()
			expect(rows.toArray.map((row) => row.name).sort()).toEqual(['first', 'second'])
			gates.get('second')!()
			await second
		} finally {
			for (const release of gates.values()) release()
			await rows.utils.close()
			await storage.cleanup()
		}
	})

for (const kind of ['memory'] as const)
	for (const order of ['subscription-first', 'result-first'] as const)
		test(`${kind}: ${order} rebases a surviving dependent onto the confirmed server identity`, async () => {
			const storage = await testStorage(kind)
			const net = transport(
				convexTest(schema, {
					'./_generated/api.ts': async () => ({}),
					'./rows.ts': async () => ({ list }),
				}),
			)
			let serverRows: Row[] = []
			let releaseCreate!: () => void
			let releaseChange!: () => void
			const createGate = new Promise<void>((resolve) => {
				releaseCreate = resolve
			})
			const changeGate = new Promise<void>((resolve) => {
				releaseChange = resolve
			})
			const changeRef = makeFunctionReference<'mutation', { id: string }, null>('rows:change')
			const client: KitClient = {
				...net.client,
				// SAFETY: this fixture query returns only the declared Row list.
				query: (async () => serverRows) as NonNullable<KitClient['query']>,
				// SAFETY: these are the two declared mutation fixtures, gated independently.
				mutation: (async (ref) => {
					if (getFunctionName(ref) === getFunctionName(createRef)) {
						await createGate
						return { id: 'server' }
					}
					await changeGate
					return null
				}) as NonNullable<KitClient['mutation']>,
			}
			const sibling = kitCollection({
				id: 'sibling',
				client,
				scope: 'Alice',
				adapter: storage.store,
				query: listRef,
			})
			const rows = kitCollection({
				id: 'dependent',
				client,
				scope: 'Alice',
				adapter: storage.store,
				query: listRef,
				mutations: {
					create: {
						mutation: createRef,
						key: (result) => result.id,
						optimistic: (args, tx) => {
							const row = { _id: tx.localId(), name: args.name }
							tx.insert(row)
							tx.in(sibling).insert(row)
						},
					},
					change: {
						mutation: changeRef,
						optimistic: (args, tx) => {
							tx.update(args.id, (draft) => {
								draft.name = 'dependent'
							})
							tx.in(sibling).update(args.id, (draft) => {
								draft.name = 'dependent'
							})
						},
					},
				},
			})
			const observed: number[] = []
			const subscriptions = [rows, sibling].map((source) =>
				source.subscribeChanges(() => {
					observed.push(source.size)
				}),
			)
			try {
				await Promise.all([rows.preload(), sibling.preload()])
				await rows.utils.awaitSync()
				const created = rows.mutations.create({ name: 'created' })
				const local = rows.toArray[0]!._id
				const changed = rows.mutations.change({ id: local })
				serverRows = [{ _id: 'server', name: 'created' }]
				if (order === 'subscription-first') await rows.utils.refresh()
				releaseCreate()
				await created
				await expect.poll(() => rows.has('server') && sibling.has('server')).toBe(true)
				for (const source of [rows, sibling])
					expect(source.toArray.map((row) => ({ _id: row._id, name: row.name }))).toEqual([
						{ _id: 'server', name: 'dependent' },
					])
				expect(observed).not.toContain(2)
				serverRows = [{ _id: 'server', name: 'dependent' }]
				releaseChange()
				await changed
				for (const source of [rows, sibling])
					expect(source.toArray.map((row) => row._id)).toEqual(['server'])
			} finally {
				releaseCreate()
				releaseChange()
				for (const subscription of subscriptions) subscription.unsubscribe()
				await rows.utils.close()
				await sibling.utils.close()
				await storage.cleanup()
			}
		})
