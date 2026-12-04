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
import { ConvexError, v } from 'convex/values'
import { createLiveQueryCollection, eq } from '@tanstack/db'
import { type KitClient, kitCollection, memoryAdapter } from '../src/sync'
import { transport } from './fixture-sync/transport'

const schema = defineSchema({
	contacts: defineTable({ name: v.string() }).index('by_name', ['name']),
	effects: defineTable({ name: v.string() }),
})
export const list = queryGeneric({
	args: {},
	handler: async (ctx) => {
		if (!(await ctx.auth.getUserIdentity()))
			throw new ConvexError({ code: 'DENIED', message: 'Access refused' })
		return ctx.db.query('contacts').collect()
	},
})
export const pages = queryGeneric({
	args: { paginationOpts: paginationOptsValidator },
	handler: (ctx, args) => ctx.db.query('contacts').withIndex('by_name').paginate(args.paginationOpts),
})
export const rename = mutationGeneric({
	args: { id: v.id('contacts'), name: v.string() },
	handler: async (ctx, args) => {
		await ctx.db.patch(args.id, { name: args.name })
		await ctx.db.insert('effects', { name: args.name })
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
		'./contacts.ts': async () => ({ list, pages, rename, detail, create, remove }),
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
	const warmDependent = createLiveQueryCollection((q) => q.from({ row: warm }))
	const warmSubscription = warmDependent.subscribeChanges(() => {})
	await warm.preload()
	await warmDependent.preload()
	expect(warm.toArray.map((row) => row.name)).toEqual(['saved'])
	expect(warmDependent.toArray.map((row) => row.name)).toEqual(['saved'])
	expect(warm.utils.getState().status).toBe('historical')
	await db.run(async (ctx) => {
		for (const row of await ctx.db.query('contacts').collect()) await ctx.db.delete(row._id)
	})
	await slow.deliver()
	await warm.utils.awaitSync()
	expect(warm.toArray).toEqual([])
	expect(warmDependent.toArray).toEqual([])
	expect(warm.utils.getState().status).toBe('live')
	warmSubscription.unsubscribe()
	await warmDependent.cleanup()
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
		const warmDependent = createLiveQueryCollection((q) => q.from({ row: warm }))
		const warmSubscription = warmDependent.subscribeChanges(() => {})
		await warm.preload()
		await warmDependent.preload()
		expect(warm.toArray[0].name).toBe('private')
		expect(warmDependent.toArray[0].name).toBe('private')
		const otherNet = transport(reader, true)
		const other = kitCollection({
			id: 'contacts',
			query,
			client: otherNet.client,
			adapter: storage.store,
			scope: 'Bob',
		})
		const otherDependent = createLiveQueryCollection((q) => q.from({ row: other }))
		const otherSubscription = otherDependent.subscribeChanges(() => {})
		void other.preload()
		await new Promise((r) => setTimeout(r, 5))
		expect(other.toArray).toEqual([])
		expect(otherDependent.toArray).toEqual([])
		const refused = kitCollection({
			id: 'contacts',
			query,
			client: transport(db).client,
			adapter: storage.store,
			scope: 'Alice',
		})
		const refusedDependent = createLiveQueryCollection((q) => q.from({ row: refused }))
		const refusedSubscription = refusedDependent.subscribeChanges(() => {})
		void refused.preload().catch(() => {})
		await expect(refused.utils.awaitSync()).rejects.toThrow('Access refused')
		expect(refused.toArray).toEqual([])
		expect(refusedDependent.toArray).toEqual([])
		refusedSubscription.unsubscribe()
		await refusedDependent.cleanup()
		await refused.utils.close()
		warmSubscription.unsubscribe()
		await warmDependent.cleanup()
		await warm.utils.close()
		otherSubscription.unsubscribe()
		await otherDependent.cleanup()
		await other.utils.close()
		const offline = kitCollection({
			id: 'contacts',
			query,
			client: transport(reader, true).client,
			adapter: storage.store,
			scope: 'Alice',
		})
		const offlineDependent = createLiveQueryCollection((q) => q.from({ row: offline }))
		const offlineSubscription = offlineDependent.subscribeChanges(() => {})
		void offline.preload()
		await new Promise((r) => setTimeout(r, 5))
		expect(offline.toArray).toEqual([])
		expect(offlineDependent.toArray).toEqual([])
		offlineSubscription.unsubscribe()
		await offlineDependent.cleanup()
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

const renameRef = makeFunctionReference<'mutation', { id: string; name: string }, string>(
	'contacts:rename',
)
const detailRef = makeFunctionReference<
	'query',
	{ id: string },
	{ _id: string; name: string } | null
>('contacts:detail')
test('native mutation helpers predict updates, isolate rollback and pass ordinary queries through', async () => {
	const db = backend()
	const id = await db.run((ctx) => ctx.db.insert('contacts', { name: 'before' }))
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	let reject!: (error: Error) => void
	let resolve!: (value: string) => void
	const calls: { id: string; name: string }[] = []
	const client = {
		...net.client,
		// SAFETY: convex-test accepts the same reference and args as the client generic transport.
		query: reader.query as NonNullable<KitClient['query']>,
		// SAFETY: this transport preserves Convex mutation args/results and only gates delivery.
		mutation: (async (_ref: typeof renameRef, args: { id: string; name: string }) => {
			calls.push(args)
			if (args.name === 'bad')
				return new Promise<string>((_, no) => {
					reject = no
				})
			return new Promise<string>((yes) => {
				resolve = async (value) => {
					await db.mutation(renameRef, args)
					yes(value)
				}
			})
		}) as NonNullable<KitClient['mutation']>,
	}
	const contacts = kitCollection({
		id: 'writes',
		query,
		client,
		scope: 'Alice',
		mutations: {
			rename: {
				mutation: renameRef,
				optimistic: (args, tx) =>
					tx.update(args.id, (d) => {
						d.name = args.name
					}),
			},
			shorthand: renameRef,
		},
		queries: { detail: detailRef },
	})
	await contacts.preload()
	await contacts.utils.awaitSync()
	const a = contacts.mutations.rename({ id, name: 'bad' })
	void a.catch(() => {})
	const b = contacts.mutations.rename({ id, name: 'winner' })
	expect(contacts.get(id)?.name).toBe('winner')
	await expect.poll(() => calls.length).toBe(1)
	reject(new Error('one failed'))
	await expect(a).rejects.toThrow('one failed')
	expect(contacts.get(id)?.name).toBe('winner')
	await expect.poll(() => calls.length).toBe(2)
	resolve('winner')
	await expect(b).resolves.toBe('winner')
	expect(contacts.get(id)?.name).toBe('winner')
	expect((await contacts.queries.detail({ id }))?.name).toBe('winner')
	await contacts.utils.close()
})

test('every native mutation queues offline, survives restart and sends original args once', async () => {
	const storage = await testStorage('node')
	const db = backend()
	const id = await db.run((ctx) => ctx.db.insert('contacts', { name: 'before' }))
	const reader = db.withIdentity({ subject: 'Alice' })
	let online = false,
		sent = 0
	const net = transport(reader)
	const client = {
		...net.client,
		// SAFETY: convex-test accepts the same reference and args as the client generic transport.
		query: reader.query as NonNullable<KitClient['query']>,
		// SAFETY: this transport preserves Convex mutation args/results and only gates delivery.
		mutation: (async (ref: typeof renameRef, args: { id: string; name: string }) => {
			sent++
			// SAFETY: convex-test resolves the mutation refs accepted at this transport boundary.
			return (db.mutation as NonNullable<KitClient['mutation']>)(ref, args)
		}) as NonNullable<KitClient['mutation']>,
		connectionState: () => ({ isWebSocketConnected: online }),
	}
	const options = {
		id: 'offline',
		client,
		query,
		scope: 'Alice',
		adapter: storage.store,
		mutations: {
			rename: {
				mutation: renameRef,
				optimistic: (
					args: { id: string; name: string },
					tx: import('../src/sync/collection').KitEditor<{ _id: string; name: string }>,
				) =>
					tx.update(args.id, (d) => {
						d.name = args.name
					}),
			},
		},
	}
	const first = kitCollection(options)
	await first.preload()
	await first.utils.awaitSync()
	const pending = first.mutations.rename({ id, name: 'queued' })
	void pending.catch(() => {})
	expect(first.get(id)?.name).toBe('queued')
	await first.utils.flushWrites()
	expect(sent).toBe(0)
	expect(first.utils.getWriteState().pendingCount).toBe(1)
	await first.utils.close()
	await storage.reopen()
	online = true
	const reopened = kitCollection({ ...options, client: { ...client }, adapter: storage.store })
	const reopenedDependent = createLiveQueryCollection((q) => q.from({ row: reopened }))
	const reopenedSubscription = reopenedDependent.subscribeChanges(() => {})
	await reopened.preload()
	await reopenedDependent.preload()
	await reopened.utils.flushWrites()
	expect(sent).toBe(1)
	expect(reopened.get(id)?.name).toBe('queued')
	expect(reopenedDependent.get(id)?.name).toBe('queued')
	expect(reopened.utils.getWriteState().pendingCount).toBe(0)
	reopenedSubscription.unsubscribe()
	await reopenedDependent.cleanup()
	await reopened.utils.close()
	await storage.cleanup()
})

// Restart crosses a real reopen: each mode runs once on a reopening adapter.
for (const [mode, kind] of [
	['landed', 'node'],
	['lost', 'indexeddb'],
	['unknown', 'node'],
	['override', 'indexeddb'],
] as const)
	test(`${kind}: restart reconciles sent ${mode} using fresh server rows`, async () => {
		const storage = await testStorage(kind)
		const db = backend()
		const id = await db.run((ctx) => ctx.db.insert('contacts', { name: 'before' }))
		const reader = db.withIdentity({ subject: 'Alice' })
		const net = transport(reader)
		let terminate!: (error: Error) => void
		let handed = false
		let connected = true
		const crashing = {
			...net.client,
			connectionState: () => ({ isWebSocketConnected: connected }),
			// SAFETY: convex-test accepts the same reference and args as the client generic transport.
		query: reader.query as NonNullable<KitClient['query']>,
			// SAFETY: this transport preserves Convex mutation args/results and only gates delivery.
		mutation: (async (ref, args) => {
				if (mode !== 'lost') {
					// SAFETY: convex-test resolves this transport's native mutation refs and args.
					await (db.mutation as NonNullable<KitClient['mutation']>)(ref, args)
				}
				handed = true
				return new Promise((_resolve, reject) => { terminate = reject })
			}) as NonNullable<KitClient['mutation']>,
		}
		const predict = (
			args: { id: string; name: string },
			tx: import('../src/sync/collection').KitEditor<{ _id: string; name: string }>,
		) =>
			tx.update(args.id, (d) => {
				d.name = args.name
			})
		const definition =
			mode === 'unknown'
				? renameRef
				: mode === 'override'
					? {
							mutation: renameRef,
							landed: (
								_args: { id: string; name: string },
								rows: readonly { _id: string; name: string }[],
							) => rows.some((row) => row.name === 'after'),
						}
					: { mutation: renameRef, optimistic: predict }
		const opts = {
			id: 'crash',
			query,
			scope: 'Alice',
			adapter: storage.store,
			mutations: { rename: definition },
		}
		const first = kitCollection({ ...opts, client: crashing })
		await first.preload()
		await first.utils.awaitSync()
		void first.mutations.rename({ id, name: 'after' }).catch(() => {})
		await expect.poll(() => handed).toBe(true)
		await first.utils.close()
		// Model actual transport death, not a still-live SDK call after collection teardown.
		connected = false
		terminate(new Error('Process terminated'))
		await new Promise(resolve => setTimeout(resolve, 0))
		// Model the dead connection's expired lease without waiting 30 seconds.
		await storage.store.outbox!('Alice', (state) => {
			for (const entry of state.entries) entry.leaseUntil = 0
		})
		await storage.reopen()
		let replayed = 0,
			uncertain = 0
		const freshNet = transport(reader, true)
		let release!: () => void
		const gate = new Promise<void>((r) => {
			release = r
		})
		const client = {
			...freshNet.client,
			// SAFETY: this transport preserves Convex query args/results and only gates delivery.
			query: (async (ref, args) => {
				await gate
				// SAFETY: convex-test resolves the query refs accepted at this transport boundary.
				return (reader.query as NonNullable<KitClient['query']>)(ref, args)
			}) as NonNullable<KitClient['query']>,
			// SAFETY: this transport preserves Convex mutation args/results and only gates delivery.
		mutation: (async (ref, args) => {
				replayed++
				// SAFETY: convex-test resolves the mutation refs accepted at this transport boundary.
				// SAFETY: convex-test resolves the mutation refs accepted at this transport boundary.
			return (db.mutation as NonNullable<KitClient['mutation']>)(ref, args)
			}) as NonNullable<KitClient['mutation']>,
		}
		const resumed = kitCollection({
			...opts,
			adapter: storage.store,
			client,
			onUncertain: () => {
				uncertain++
			},
		})
		void resumed.preload()
		await new Promise((r) => setTimeout(r, 10))
		// The restored 'before' row must never make the landed write look lost.
		expect(replayed).toBe(0)
		release()
		await freshNet.deliver()
		await resumed.utils.flushWrites()
		if (mode === 'lost') {
			// Absence cannot distinguish a lost call from one still committing: the host authorizes retry.
			expect(replayed).toBe(0)
			expect(uncertain).toBe(1)
			expect(resumed.utils.getWriteState().pending.map(w => w.status)).toEqual(['uncertain'])
			await resumed.utils.retryWrite(resumed.utils.getWriteState().pending[0].id)
			await resumed.utils.flushWrites()
		}
		if (mode === 'unknown') {
			expect(replayed).toBe(0)
			expect(uncertain).toBe(1)
			expect(resumed.utils.getWriteState().pending[0].status).toBe('uncertain')
			await resumed.utils.discardWrite(resumed.utils.getWriteState().pending[0].id)
		} else {
			expect(replayed).toBe(mode === 'lost' ? 1 : 0)
			expect(await db.run((ctx) => ctx.db.query('effects').collect())).toHaveLength(1)
		}
		await resumed.utils.close()
		await storage.cleanup()
	})

export const create = mutationGeneric({
	args: { name: v.string() },
	handler: async (ctx, args) => ctx.db.insert('contacts', args),
})
export const remove = mutationGeneric({
	args: { id: v.id('contacts') },
	handler: async (ctx, args) => {
		await ctx.db.delete(args.id)
		return null
	},
})
const createRef = makeFunctionReference<'mutation', { name: string }, string>('contacts:create')
const removeRef = makeFunctionReference<'mutation', { id: string }, null>('contacts:remove')
test('predicted insert and delete replace local ids without replacing the collection', async () => {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({}),
		'./contacts.ts': async () => ({ list, pages, rename, detail, create, remove }),
	})
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	let release!: () => void
	const gate = new Promise<void>((r) => {
		release = r
	})
	const client = {
		...net.client,
		// SAFETY: convex-test accepts the same reference and args as the client generic transport.
		query: reader.query as NonNullable<KitClient['query']>,
		// SAFETY: this transport preserves Convex mutation args/results and only gates delivery.
		mutation: (async (ref, args) => {
			await gate
			// SAFETY: convex-test resolves the mutation refs accepted at this transport boundary.
			return (db.mutation as NonNullable<KitClient['mutation']>)(ref, args)
		}) as NonNullable<KitClient['mutation']>,
	}
	const contacts = kitCollection({
		id: 'insert',
		query,
		client,
		scope: 'Alice',
		mutations: {
			create: {
				mutation: createRef,
				optimistic: (args, tx) => tx.insert({ _id: tx.localId(), name: args.name }),
			},
			remove: { mutation: removeRef, optimistic: (args, tx) => tx.delete(args.id) },
		},
	})
	await contacts.preload()
	await contacts.utils.awaitSync()
	const same = contacts
	const inserting = contacts.mutations.create({ name: 'new' })
	const local = contacts.toArray[0]._id
	expect(local).toMatch(/^sync:local:/)
	release()
	const real = await inserting
	await contacts.utils.flushWrites()
	expect(contacts).toBe(same)
	expect(contacts.toArray[0]._id).toBe(real)
	expect(contacts.utils.getRowKey(contacts.toArray[0])).toBe(local)
	const deleting = contacts.mutations.remove({ id: real })
	expect(contacts.toArray).toEqual([])
	await deleting
	await contacts.utils.flushWrites()
	expect(contacts.toArray).toEqual([])
	await contacts.utils.close()
})

test('state snapshots are stable and notify alongside rows; purge clears both collections', async () => {
	const db = backend()
	await db.run((ctx) => ctx.db.insert('contacts', { name: 'saved' }))
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	const client = net.client
	const adapter = memoryAdapter()
	const a = kitCollection({ id: 'a', query, client, adapter, scope: 'Alice' }),
		b = kitCollection({ id: 'b', query, client, adapter, scope: 'Alice' })
	const observed: string[] = []
	const release = a.subscribeChanges(() => {
		if (a.toArray.length) observed.push(a.utils.getState().status)
	})
	await Promise.all([a.preload(), b.preload()])
	await a.utils.awaitSync()
	expect(observed).not.toContain('loading')
	expect(a.utils.getState()).toBe(a.utils.getState())
	expect(a.utils.getWriteState()).toBe(a.utils.getWriteState())
	let notifications = 0
	const un = a.utils.subscribeState(() => {
		notifications++
	})
	await a.utils.purge()
	expect(a.toArray).toEqual([])
	expect(b.toArray).toEqual([])
	expect(notifications).toBeGreaterThan(0)
	un()
	release.unsubscribe()
	await a.utils.close()
})

export const filtered = queryGeneric({
	args: { name: v.string() },
	handler: async (ctx, args) =>
		(await ctx.db.query('contacts').collect()).filter((row) => row.name === args.name),
})
test('args thunk refresh changes storage and refusal identity without leaking previous rows', async () => {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({}),
		'./contacts.ts': async () => ({ filtered }),
	})
	for (const name of ['a', 'b']) await db.run((ctx) => ctx.db.insert('contacts', { name }))
	const net = transport(db)
	let name = 'a'
	const ref = makeFunctionReference<'query', { name: string }, { _id: string; name: string }[]>(
		'contacts:filtered',
	)
	const c = kitCollection({
		id: 'args',
		query: ref,
		args: () => ({ name }),
		// SAFETY: convex-test provides the query transport for the declared test refs.
		client: { ...net.client, query: db.query as NonNullable<KitClient['query']> },
		scope: 'public',
	})
	await c.preload()
	await c.utils.awaitSync()
	expect(c.toArray.map((r) => r.name)).toEqual(['a'])
	name = 'b'
	await c.utils.refresh()
	expect(c.toArray.map((r) => r.name)).toEqual(['b'])
	await c.utils.close()
})

test('a disconnected rejection is uncertain and never blindly reissued in the live session', async () => {
	const db = backend()
	const id = await db.run((ctx) => ctx.db.insert('contacts', { name: 'before' }))
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	let online = true, calls = 0
	const client: KitClient = {
		...net.client,
		// SAFETY: convex-test's query transport accepts the same reference and args at this test boundary.
		// SAFETY: convex-test accepts the same reference and args as the client generic transport.
		query: reader.query as NonNullable<KitClient['query']>,
		connectionState: () => ({ isWebSocketConnected: online }),
		mutation: async () => {
			calls++
			online = false
			throw new Error('Connection closed without acknowledgement')
		},
	}
	const c = kitCollection({ id: 'uncertain', query, client, scope: 'Alice', mutations: { rename: { mutation: renameRef, optimistic: (args, tx) => tx.update(args.id, d => { d.name = args.name }) } } })
	await c.preload()
	await c.utils.awaitSync()
	void c.mutations.rename({ id, name: 'after' }).catch(() => {})
	await expect.poll(() => calls).toBe(1)
	online = true
	await c.utils.flushWrites().catch(() => {})
	expect(c.utils.getWriteState().pending[0].status).toBe('uncertain')
	expect(calls).toBe(1)
	await c.utils.close()
})

test('a mutation admitted during a send is drained without another user action', async () => {
	const db = backend()
	const id = await db.run(ctx => ctx.db.insert('contacts', { name: 'before' }))
	const reader = db.withIdentity({ subject: 'Alice' })
	let release!: () => void
	const gate = new Promise<void>(resolve => { release = resolve })
	let calls = 0
	const client: KitClient = {
		...transport(reader).client,
		// SAFETY: this mock supplies the generic mutation transport; the test asserts delivery count only.
		mutation: (async () => { calls++; if (calls === 1) await gate; return 'ok' }) as NonNullable<KitClient['mutation']>,
	}
	const c = kitCollection({ id: 'drain', query, client, adapter: memoryAdapter(), scope: 'Alice', mutations: { rename: renameRef } })
	await c.preload()
	const a = c.mutations.rename({ id, name: 'A' })
	await expect.poll(() => calls).toBe(1)
	const b = c.mutations.rename({ id, name: 'B' })
	await expect.poll(() => c.utils.getWriteState().pendingCount).toBe(2)
	release()
	await a
	await expect.poll(() => calls).toBe(2)
	await b
	await c.utils.flushWrites()
	await c.utils.close()
})

test('default memory cache is isolated between Convex clients', async () => {
	const db = backend()
	await db.run(ctx => ctx.db.insert('contacts', { name: 'private' }))
	const a = kitCollection({ id: 'same', query, client: transport(db.withIdentity({ subject: 'Alice' })).client, scope: 'Alice' })
	await a.preload()
	await a.utils.awaitSync()
	const b = kitCollection({ id: 'same', query, client: transport(db, true).client, scope: 'Alice' })
	void b.preload().catch(() => {})
	await new Promise(resolve => setTimeout(resolve, 0))
	expect(b.toArray).toEqual([])
	await a.utils.close()
	await b.utils.close()
})


test('loaded native prefix has no holes after a live insertion crosses a page boundary', async () => {
 const db = backend()
 for (const name of ['a', 'b', 'c', 'd', 'e']) await db.run(ctx => ctx.db.insert('contacts', { name }))
 const net = transport(db)
 const ref = makeFunctionReference<'query', {paginationOpts: {cursor: string|null; numItems: number}}, {page: {_id: string; name: string}[]; continueCursor: string; isDone: boolean}>('contacts:pages')
 const c = kitCollection({id: 'prefix', query: ref, pageSize: 2, client: net.client, scope: 'public'})
 await c.preload()
 await c.utils.awaitSync()
 await c.loadMore()
 await db.run(ctx => ctx.db.insert('contacts', {name: 'aa'}))
 await net.deliver()
 expect(c.toArray.map(r => r.name).sort()).toEqual(['a','aa','b','c','d'])
 
 await c.utils.close()
})


for (const kind of ['indexeddb'] as const) test(`${kind}: uncertain blocks the collection and lets unrelated collections drain`, async () => {
 const storage = await testStorage(kind)
 const db = backend(), reader = db.withIdentity({subject:'Alice'})
 const id = await db.run(ctx => ctx.db.insert('contacts', {name:'before'}))
 let sent = 0
 const client: KitClient = {...transport(reader).client,
 // SAFETY: the crashing transport accepts validated native mutation refs and intentionally never acknowledges.
 mutation: (async () => {sent++; return new Promise(() => {})}) as NonNullable<KitClient['mutation']>}
 const options = {id:'related',query,scope:'Alice',adapter:storage.store,mutations:{rename:renameRef}}
 const c = kitCollection({...options,client})
 await c.preload()
 void c.mutations.rename({id,name:'ambiguous'}).catch(() => {})
 await expect.poll(() => sent).toBe(1)
 void c.mutations.rename({id,name:'dependent'}).catch(() => {})
 await expect.poll(() => c.utils.getWriteState().pendingCount).toBe(2)
 await c.utils.close()
 await storage.store.outbox!('Alice', state => {for(const e of state.entries) e.leaseUntil = 0})
 await storage.reopen()
 const calls: string[] = []
 const resumedClient: KitClient = {...transport(reader).client,
 // SAFETY: convex-test implements the generic native client transport.
 query: reader.query as NonNullable<KitClient['query']>,
 // SAFETY: all refs are native fixtures, with the same args as the client API.
 mutation: (async (ref,args) => {
 calls.push(args.name)
 // SAFETY: convex-test resolves native fixture mutation references and arguments.
 return (reader.mutation as NonNullable<KitClient['mutation']>)(ref,args)
 }) as NonNullable<KitClient['mutation']>}
 const r = kitCollection({...options,client:resumedClient,adapter:storage.store})
 const unrelated = kitCollection({...options,id:'unrelated',client:resumedClient,adapter:storage.store})
 await Promise.all([r.preload(),unrelated.preload()])
 await unrelated.mutations.rename({id,name:'unrelated'})
 await r.utils.flushWrites()
 expect(calls).toEqual(['unrelated'])
 expect(r.utils.getWriteState().pending.map(w => w.status).sort()).toEqual(['queued','uncertain'])
 await r.utils.discardWrite(r.utils.getWriteState().pending.find(w => w.status === 'uncertain')!.id)
 await r.utils.flushWrites()
 expect(calls).toEqual(['unrelated','dependent'])
 await r.utils.close()
 await storage.cleanup()
})


test('a failed durable acknowledgement retries storage without reissuing the live native call', async () => {
 const base=memoryAdapter(),db=backend(),reader=db.withIdentity({subject:'Alice'})
 const id=await db.run(ctx=>ctx.db.insert('contacts',{name:'before'}))
 let calls=0, failAck=true
 const adapter: import('../src/sync').SyncPersistence={...base,outbox:(scope,change,selection)=>base.outbox!(scope,state=>{
  const result=change(state)
  if(calls>0 && failAck && !state.entries.length && !state.failed.length){failAck=false;throw new Error('ack unavailable')}
  return result
 },selection)}
 const client: KitClient={...transport(reader).client,
 // SAFETY: convex-test dispatches native mutation references and their inferred arguments.
 mutation:(async(ref,args)=>{
 calls++
 // SAFETY: convex-test preserves native mutation reference and argument dispatch.
 return (reader.mutation as NonNullable<KitClient['mutation']>)(ref,args)
 }) as NonNullable<KitClient['mutation']>}
 const c=kitCollection({id:'ack',query,client,scope:'Alice',adapter,mutations:{rename:renameRef}})
 await c.preload()
 const reply=c.mutations.rename({id,name:'after'})
 void reply.catch(()=>{})
 await expect.poll(()=>failAck).toBe(false)
 await c.utils.retryPersistence()
 await c.utils.flushWrites()
 await expect(reply).resolves.toBe('after')
 expect(calls).toBe(1)
 expect(await db.run(ctx=>ctx.db.query('effects').collect())).toHaveLength(1)
 await c.utils.close()
})

test('retryPersistence recovers an initial outbox load failure', async () => {
 const base=memoryAdapter(),db=backend(),reader=db.withIdentity({subject:'Alice'})
 const id=await db.run(ctx=>ctx.db.insert('contacts',{name:'before'}))
 let fail=true
 const adapter: import('../src/sync').SyncPersistence={...base,outbox:async(...args)=>{
  if(fail){fail=false;throw new Error('outbox unavailable')}
  return base.outbox!(...args)
 }}
 const client: KitClient={...transport(reader).client,
 // SAFETY: convex-test dispatches the same generic native mutation reference and args.
 mutation:reader.mutation as NonNullable<KitClient['mutation']>}
 const c=kitCollection({id:'load-recovery',query,client,scope:'Alice',adapter,mutations:{rename:renameRef}})
 await c.preload()
 await expect(c.utils.awaitSync()).rejects.toThrow('outbox unavailable')
 await c.utils.retryPersistence()
 await expect(c.mutations.rename({id,name:'recovered'})).resolves.toBe('recovered')
 await c.utils.close()
})
