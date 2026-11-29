// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { makeFunctionReference } from 'convex/server'
import type { ConvexClient } from 'convex/browser'
import { createSync, createMemoryPersistence } from '../src/sync'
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
		sends = 0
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
			return execute(ref, args)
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
