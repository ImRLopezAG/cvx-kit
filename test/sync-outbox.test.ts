// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { makeFunctionReference } from 'convex/server'
import type { ConvexClient } from 'convex/browser'
import { createSync, createMemoryPersistence, SyncRetryableWriteError } from '../src/sync'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { tableMutationMetadata } from '../src/querying'
import { api, schema } from './fixture-sync/functions'
import { renameOwned } from './fixture-sync/writes'
import { transport } from './fixture-sync/transport'

const ref = makeFunctionReference<'mutation', { id: string; name: string }, null>(
	'writes:renameOwned',
)
async function setup() {
	const t = convexTest(schema, {
		'./projects.ts': () => import('./fixture-sync/functions'),
		'./writes.ts': () => import('./fixture-sync/writes'),
		'./_generated/server.ts': async () => ({}),
	})
	const id = await t.run((ctx) =>
		ctx.db.insert('projects', { name: 'before', budget: 1, status: 'active' }),
	)
	const reader = t.withIdentity({ subject: 'Alice' }),
		net = transport(reader)
	let online = false,
		sends = 0,
		lose = false
	const listeners = new Set<() => void>()
	// SAFETY: production query overloads accept these actual validated references.
	const query = reader.query as ConvexClient['query']
	// SAFETY: production mutation overloads accept these actual validated references.
	const execute = reader.mutation as ConvexClient['mutation']
	const client = {
		...net.client,
		query,
		mutation: (async (ref, args) => {
			sends++
			if (!online) throw new Error('offline send')
			const result = await execute(ref, args)
			if (lose) {
				lose = false
				throw new SyncRetryableWriteError('ack lost')
			}
			return result
		}) satisfies ConvexClient['mutation'],
		connectionState: () => ({ isWebSocketConnected: online }),
		subscribeToConnectionState: (listener: () => void) => {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
	}
	const manifest = unsafeTrustGeneratedSyncManifest({
		'writes:renameOwned': (await tableMutationMetadata(renameOwned))!,
	})
	return {
		t,
		id,
		net,
		client,
		manifest,
		online: () => {
			online = true
			listeners.forEach((fn) => fn())
		},
		sends: () => sends,
		loseAck: () => {
			lose = true
		},
	}
}

test('offline writes save before send and rebuild their effects after restart', async () => {
	const f = await setup(),
		persistence = createMemoryPersistence()
	const first = createSync({ client: f.client, scope: 'A', persistence, manifest: f.manifest })
	const list = first.list(api.projects.list, { status: 'active' }),
		hold = list.utils.retain()
	await list.utils.awaitSync()
	const pending = first.mutation(ref, { id: f.id, name: 'saved' })
	const cancelled = pending.catch((error) => error)
	await first.flushWrites()
	expect(list.toArray[0]?.name).toBe('saved')
	expect(first.getWriteState()).toMatchObject({ pendingCount: 1, online: false })
	expect(f.sends()).toBe(0)
	hold()
	await first.close()
	expect(await cancelled).toBeInstanceOf(Error)
	const second = createSync({ client: f.client, scope: 'A', persistence, manifest: f.manifest })
	const restored = second.list(api.projects.list, { status: 'active' }),
		release = restored.utils.retain()
	await restored.utils.awaitSync()
	await second.flushWrites()
	expect(restored.toArray[0]?.name).toBe('saved')
	f.online()
	await second.flushWrites()
	expect(f.sends()).toBe(1)
	expect(second.getWriteState().pendingCount).toBe(0)
	expect(await f.t.run((ctx) => ctx.db.get(f.id))).toMatchObject({ name: 'saved' })
	release()
	await second.close()
})

test('queue loading recovers through retry and no failed load is permanently cached', async () => {
	const f = await setup(),
		base = createMemoryPersistence()
	let failing = true
	const persistence = {
		...base,
		// SAFETY: this fault wrapper forwards the unchanged generic outbox contract after the injected failure.
		outbox: ((...args: Parameters<NonNullable<typeof base.outbox>>) => {
			if (failing) return Promise.reject(new Error('queue locked'))
			return base.outbox!(...args)
		}) as NonNullable<typeof base.outbox>,
	}
	const sync = createSync({ client: f.client, scope: 'A', persistence, manifest: f.manifest })
	await expect(sync.flushWrites()).rejects.toThrow('queue locked')
	failing = false
	await sync.retryInvalidations()
	await expect(sync.flushWrites()).resolves.toBeUndefined()
	await sync.close()
})

test('ordered rejection is observable with original arguments and does not block the next write', async () => {
	const f = await setup(),
		failed: { originalArgs: import('convex/server').DefaultFunctionArgs }[] = []
	const sync = createSync({
		client: f.client,
		scope: 'A',
		manifest: f.manifest,
		writes: {
			onFailed: (write) => {
				failed.push(write)
			},
		},
	})
	const a = sync.mutation(ref, { id: f.id, name: 'reject' }).catch((error) => error)
	const b = sync.mutation(ref, { id: f.id, name: 'accepted' })
	await sync.flushWrites()
	f.online()
	await sync.flushWrites()
	expect(await a).toBeInstanceOf(Error)
	expect(await b).toBe(null)
	expect(f.sends()).toBe(2)
	expect(failed).toMatchObject([{ originalArgs: { id: f.id, name: 'reject' } }])
	expect(sync.getWriteState().failed).toHaveLength(1)
	expect(await f.t.run((ctx) => ctx.db.get(f.id))).toMatchObject({ name: 'accepted' })
	await sync.close()
})

test('a lost acknowledgement retries the same receipt without a second effect', async () => {
	const f = await setup(),
		persistence = createMemoryPersistence()
	const sync = createSync({
		client: f.client,
		scope: 'A',
		manifest: f.manifest,
		persistence,
		writes: { retryMs: 10000 },
	})
	f.loseAck()
	const pending = sync.mutation(ref, { id: f.id, name: 'once' })
	await sync.flushWrites()
	f.online()
	await sync.flushWrites()
	expect(sync.getWriteState().pendingCount).toBe(1)
	await sync.flushWrites()
	expect(await pending).toBe(null)
	expect(f.sends()).toBe(2)
	expect(await f.t.run((ctx) => ctx.db.query('syncReceipts').collect())).toHaveLength(1)
	await sync.close()
})

test('an invalid explicit editor aborts a declared write before it is saved or sent', async () => {
	const f = await setup(),
		sync = createSync({ client: f.client, scope: 'A', manifest: f.manifest })
	f.online()
	const pending = sync.mutation(
		ref,
		{ id: f.id, name: 'must not send' },
		{
			optimistic: () => {
				throw new Error('bad editor')
			},
		},
	)
	await expect(pending).rejects.toThrow('bad editor')
	await sync.flushWrites()
	expect(f.sends()).toBe(0)
	expect(sync.getWriteState().pendingCount).toBe(0)
	await sync.close()
})

test('queued insert dependencies rewrite to the real id and keep original rejection arguments', async () => {
	const f = await setup()
	const { insertOwned } = await import('./fixture-sync/writes')
	const manifest = unsafeTrustGeneratedSyncManifest({
		...f.manifest,
		'writes:insertOwned': (await tableMutationMetadata(insertOwned))!,
	})
	const sync = createSync({ client: f.client, scope: 'A', manifest })
	const clientKey = 'sync:local:dependency'
	const insert = sync.mutation(
		makeFunctionReference<'mutation', { name: string; budget: number; status: 'active' }, string>(
			'writes:insertOwned',
		),
		{ name: 'new', budget: 2, status: 'active' },
		{ clientKey },
	)
	const patch = sync.mutation(ref, { id: clientKey, name: 'reject' }).catch((error) => error)
	await sync.flushWrites()
	f.online()
	await sync.flushWrites()
	const id = await insert
	expect(await patch).toBeInstanceOf(Error)
	// SAFETY: the insert reference returns the projects id issued by this native schema.
	expect(await f.t.run((ctx) => ctx.db.get(id as typeof f.id))).toMatchObject({ name: 'new' })
	expect(sync.getWriteState().failed[0]).toMatchObject({
		originalArgs: { id: clientKey, name: 'reject' },
	})
	await sync.close()
})

test('unsupported nested local references are rejected before queue admission', async () => {
	const f = await setup(),
		sync = createSync({ client: f.client, scope: 'A', manifest: f.manifest })
	await expect(sync.mutation(ref, { id: f.id, name: 'sync:local:unknown' })).rejects.toThrow(
		'Unsupported queued dependency',
	)
	expect(sync.getWriteState().pendingCount).toBe(0)
	await sync.close()
})

test('a rejected insert rejects its queued dependents without sending them', async () => {
	const f = await setup(),
		sync = createSync({ client: f.client, scope: 'A', manifest: f.manifest })
	await expect(sync.mutation(ref, { id: 'sync:local:missing', name: 'no' })).rejects.toThrow(
		'Unsupported queued dependency',
	)
	expect(sync.getWriteState().pendingCount).toBe(0)
	await sync.close()
})

test('queue bounds reject admission without poisoning close and memory storage never claims reload durability', async () => {
	const f = await setup(),
		sync = createSync({
			client: f.client,
			scope: 'A',
			manifest: f.manifest,
			writes: { maxEntries: 1 },
		})
	const first = sync.mutation(ref, { id: f.id, name: 'saved' }).catch((error) => error)
	await sync.flushWrites()
	await expect(sync.mutation(ref, { id: f.id, name: 'overflow' })).rejects.toThrow('bounds')
	expect(sync.getWriteState().durable).toBe(false)
	await sync.close()
	expect(await first).toBeInstanceOf(Error)
})
