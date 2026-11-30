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
import { storageKinds, testStorage } from './fixture-sync/stores'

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

test.each(storageKinds)(
	'%s offline writes save before send and rebuild their effects after restart',
	async (kind) => {
		const f = await setup(),
			storage = await testStorage(kind)
		const persistence = storage.store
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
		await storage.reopen()
		f.net.pause()
		const second = createSync({
			client: f.client,
			scope: 'A',
			persistence: storage.store,
			manifest: f.manifest,
		})
		const restored = second.list(api.projects.list, { status: 'active' }),
			release = restored.utils.retain()
		await restored.preload()
		expect(restored.utils.getState().status).toBe('historical')
		await second.flushWrites()
		expect(restored.toArray[0]?.name).toBe('saved')
		f.online()
		await second.flushWrites()
		expect(f.sends()).toBe(1)
		expect(second.getWriteState().pendingCount).toBe(0)
		expect(await f.t.run((ctx) => ctx.db.get(f.id))).toMatchObject({ name: 'saved' })
		release()
		await second.close()
		await storage.cleanup()
	},
)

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
	await expect(sync.flushWrites()).rejects.toThrow('ack lost')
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
	const f = await setup()
	const { insertOwned } = await import('./fixture-sync/writes')
	const manifest = unsafeTrustGeneratedSyncManifest({
		...f.manifest,
		'writes:insertOwned': (await tableMutationMetadata(insertOwned))!,
	})
	const sync = createSync({ client: f.client, scope: 'A', manifest })
	const clientKey = 'sync:local:rejected'
	const insert = sync
		.mutation(
			makeFunctionReference<'mutation', { name: string; budget: number; status: 'active' }, string>(
				'writes:insertOwned',
			),
			{ name: 'reject', budget: 2, status: 'active' },
			{ clientKey },
		)
		.catch((e) => e)
	const patch = sync.mutation(ref, { id: clientKey, name: 'dependent' }).catch((e) => e)
	await sync.flushWrites()
	f.online()
	await sync.flushWrites()
	expect(await insert).toBeInstanceOf(Error)
	expect(await patch).toBeInstanceOf(Error)
	expect(f.sends()).toBe(1)
	expect(sync.getWriteState().failed).toHaveLength(2)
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

test.each(['count', 'bytes'] as const)(
	'queue %s admission includes retained failures and is recoverable',
	async (kind) => {
		const f = await setup(),
			sync = createSync({
				client: f.client,
				scope: 'A',
				manifest: f.manifest,
				writes: kind === 'count' ? { maxEntries: 1 } : { maxBytes: 1000 },
			})
		const a = sync
			.mutation(ref, { id: f.id, name: kind === 'count' ? 'reject' : 'x'.repeat(2000) })
			.catch((e) => e)
		if (kind === 'count') {
			await sync.flushWrites()
			f.online()
			await sync.flushWrites()
			expect(await a).toBeInstanceOf(Error)
			await expect(sync.mutation(ref, { id: f.id, name: 'later' })).rejects.toThrow('bounds')
			await sync.dismissFailedWrite(sync.getWriteState().failed[0]!.id)
			expect(await sync.mutation(ref, { id: f.id, name: 'later' })).toBe(null)
		} else expect(await a).toBeInstanceOf(Error)
		await sync.close()
	},
)

test('a changed manifest never reconstructs an obsolete optimistic proposal on startup', async () => {
	const f = await setup(),
		persistence = createMemoryPersistence()
	const first = createSync({ client: f.client, scope: 'A', persistence, manifest: f.manifest })
	const pending = first.mutation(ref, { id: f.id, name: 'obsolete' }).catch((error) => error)
	await first.flushWrites()
	await first.close()
	await pending
	const changed = unsafeTrustGeneratedSyncManifest({
		'writes:renameOwned': { ...f.manifest['writes:renameOwned']!, fingerprint: 'changed' },
	})
	const second = createSync({ client: f.client, scope: 'A', persistence, manifest: changed })
	const list = second.list(api.projects.list, { status: 'active' }),
		release = list.utils.retain()
	await list.utils.awaitSync()
	await second.flushWrites()
	expect(list.toArray[0]?.name).toBe('before')
	release()
	await second.close()
})

test.each(['load', 'append', 'claim', 'result', 'remove', 'failure', 'purge'] as const)(
	'queue %s storage failure is observable and recoverable through the session ledger',
	async (stage) => {
		const f = await setup(),
			base = createMemoryPersistence()
		let armed = stage === 'load',
			calls = 0
		const persistence = {
			...base,
			outbox: (async (scope, change, select) => {
				calls++
				if (armed) throw new Error('outbox locked')
				return base.outbox!(scope, change, select)
			}) satisfies NonNullable<typeof base.outbox>,
		}
		const sync = createSync({
			client: f.client,
			scope: 'A',
			persistence,
			manifest: f.manifest,
			writes: { retryMs: 10000 },
		})
		if (stage === 'load') {
			await expect(sync.flushWrites()).rejects.toThrow('outbox locked')
		} else if (stage === 'purge') {
			await sync.flushWrites()
			armed = true
			await expect(sync.purge()).rejects.toThrow('outbox locked')
		} else {
			await sync.flushWrites()
			const before = calls
			// Fail the requested storage boundary, leaving all earlier operations intact.
			persistence.outbox = async (scope, change, select) => {
				calls++
				const offset = stage === 'append' ? 1 : stage === 'claim' ? 2 : stage === 'remove' ? 4 : 3
				if (armed || calls === before + offset) {
					armed = true
					throw new Error('outbox locked')
				}
				return base.outbox!(scope, change, select)
			}
			const pending = sync
				.mutation(ref, { id: f.id, name: stage === 'failure' ? 'reject' : 'queued' })
				.catch((e) => e)
			if (stage === 'append') await expect(pending).resolves.toBeInstanceOf(Error)
			else {
				await sync.flushWrites()
				f.online()
				await expect(sync.flushWrites()).rejects.toThrow('outbox locked')
			}
		}
		await expect(sync.close()).rejects.toThrow('outbox locked')
		armed = false
		if (stage === 'purge') await sync.purge()
		else await sync.retryInvalidations()
		await sync.close()
	},
)

test('a peer may finish a saved write without leaving the originating session proposal pending', async () => {
	const f = await setup(),
		persistence = createMemoryPersistence()
	const first = createSync({ client: f.client, scope: 'A', persistence, manifest: f.manifest })
	const pending = first.mutation(ref, { id: f.id, name: 'peer completed' })
	await first.flushWrites()
	// Reopen a peer over the same scope while the originating transport remains offline.
	const peer = createSync({
		client: {
			...f.client,
			connectionState: () => ({ isWebSocketConnected: true }),
			subscribeToConnectionState: () => () => {},
			// SAFETY: the peer transport accepts the same validated function-reference overload.
			mutation: f.t.withIdentity({ subject: 'Alice' }).mutation as ConvexClient['mutation'],
		},
		scope: 'A',
		persistence,
		manifest: f.manifest,
	})
	await peer.flushWrites()
	f.online()
	await first.flushWrites()
	let settled = false
	void pending.then(() => {
		settled = true
	})
	await Promise.resolve()
	expect(settled).toBe(true)
	expect(await pending).toBe(null)
	expect(await f.t.run((ctx) => ctx.db.query('syncReceipts').collect())).toHaveLength(1)
	await first.close()
	await peer.close()
})

test('ordered replay coalesces confirmation refresh without exposing an earlier frame', async () => {
	const f = await setup()
	let reads = 0
	const sync = createSync({
		scope: 'A',
		manifest: f.manifest,
		client: {
			...f.client,
			query: async (ref, args) => {
				reads++
				return f.client.query(ref, args)
			},
		},
	})
	const list = sync.list(api.projects.list, { status: 'active' }),
		release = list.utils.retain()
	await list.utils.awaitSync()
	const promises = Array.from({ length: 10 }, (_, i) =>
		sync.mutation(ref, { id: f.id, name: `queued-${i}` }),
	)
	await sync.flushWrites()
	expect(list.toArray[0]?.name).toBe('queued-9')
	reads = 0
	f.online()
	await sync.flushWrites()
	await Promise.all(promises)
	expect(reads).toBe(1)
	expect(list.toArray[0]?.name).toBe('queued-9')
	release()
	await sync.close()
})

for (const kind of storageKinds)
	for (const recovery of ['flush', 'scheduled', 'resume', 'reconnect', 'retry', 'restart'] as const)
		test(`${kind} retries confirming refresh through ${recovery} without replay or flicker`, async () => {
			const f = await setup(),
				storage = await testStorage(kind)
			let attempts = 0,
				remaining = recovery === 'restart' ? Infinity : 3,
				settled = false
			// SAFETY: this transport forwards the original typed query arguments/results after retryable fault injection.
			const query = (async (...args: Parameters<ConvexClient['query']>) => {
				attempts++
				if (remaining-- > 0) throw new SyncRetryableWriteError('refresh temporarily unavailable')
				return f.client.query(...args)
			}) as ConvexClient['query']
			const first = createSync({
				client: { ...f.client, query },
				scope: 'refresh',
				persistence: storage.store,
				manifest: f.manifest,
				writes: { retryMs: recovery === 'scheduled' ? 1 : 100000 },
			})
			const list = first.list(api.projects.list, { status: 'active' }),
				release = list.utils.retain()
			await list.utils.awaitSync()
			const names: string[] = []
			const subscription = list.subscribeChanges(() => {
				if (list.toArray[0]) names.push(list.toArray[0].name)
			})
			const pending = first
				.mutation(ref, { id: f.id, name: 'committed' })
				.finally(() => {
					settled = true
				})
				.catch((error) => error)
			try {
				await first.flushWrites()
				f.online()
				await first.flushWrites().catch(() => {})
				expect(list.toArray[0]?.name).toBe('committed')
				expect(settled).toBe(false)
				if (recovery === 'restart') {
					release()
					await first.close()
					await pending
					remaining = 0
					const next = createSync({
						client: { ...f.client, query },
						scope: 'refresh',
						persistence: storage.store,
						manifest: f.manifest,
					})
					const rows = next.list(api.projects.list, { status: 'active' }),
						hold = rows.utils.retain()
					try {
						await next.flushWrites()
						await rows.utils.awaitSync()
						expect(rows.toArray[0]?.name).toBe('committed')
						expect(next.getWriteState().pendingCount).toBe(0)
					} finally {
						hold()
						await next.close()
					}
				} else {
					for (let i = 0; i < 4 && !settled; i++) {
						if (recovery === 'resume') await first.resumeWrites()
						if (recovery === 'reconnect') f.online()
						if (recovery === 'retry') await first.retryInvalidations().catch(() => {})
						if (recovery !== 'scheduled') await first.flushWrites().catch(() => {})
						else await new Promise((resolve) => setTimeout(resolve, 15))
					}
					expect(settled).toBe(true)
					expect(await pending).toBe(null)
					expect(first.getWriteState().pendingCount).toBe(0)
					expect(attempts).toBeGreaterThanOrEqual(4)
					expect(names).not.toContain('before')
				}
				expect(f.sends()).toBe(1)
				expect(await f.t.run((ctx) => ctx.db.query('syncReceipts').collect())).toHaveLength(1)
			} finally {
				subscription.unsubscribe()
				release()
				await first.close().catch(() => {})
				await pending
				await storage.cleanup()
			}
		})
