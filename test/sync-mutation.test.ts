// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { createSync, createMemoryPersistence } from '../src/sync'
import { api, schema } from './fixture-sync/functions'
import { writeApi, addRef, dropRef } from './fixture-sync/writes'
import type { ConvexClient } from 'convex/browser'
import { transport } from './fixture-sync/transport'

async function setup() {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
		'./writes.ts': () => import('./fixture-sync/writes'),
	})
	const id = await db.run((ctx) =>
		ctx.db.insert('projects', { name: 'before', budget: 1, status: 'active' }),
	)
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	// SAFETY: erase convex-test's additional callback overload; this client accepts actual validated references only.
	const execute = reader.mutation as ConvexClient['mutation']
	// SAFETY: same validated query references, without convex-test's callback overload.
	const query = reader.query as ConvexClient['query']
	const mutation: ConvexClient['mutation'] = async (ref, args) => {
		await gate
		return execute(ref, args)
	}
	const client = { ...net.client, query, mutation }
	return { id, reader, net, client, release }
}

test('optimistic patch paints immediately and reconciles normalized server data without the old frame', async () => {
	const { client, id, release } = await setup()
	const sync = createSync({ client, scope: 'A' })
	const source = sync.list(api.projects.list, { status: 'active' })
	const hold = source.utils.retain()
	await source.utils.awaitSync()
	const seen: string[] = []
	const unsubscribe = source.subscribeChanges(() => {
		seen.push(source.toArray[0]?.name ?? 'empty')
	})
	const pending = sync.mutation(
		writeApi.writes.rename,
		{ id, name: '  after  ' },
		{
			optimistic: (edit) => {
				edit.patch(source, id, { name: '  after  ' })
			},
		},
	)
	expect(source.toArray[0]?.name).toBe('  after  ')
	release()
	expect(await pending).toBe('after')
	expect(source.toArray[0]?.name).toBe('after')
	expect(seen).not.toContain('before')
	unsubscribe.unsubscribe()
	hold()
	await sync.close()
})

test('a rejected Convex mutation rolls back the optimistic layer and reaches the caller', async () => {
	const { client, id, release } = await setup()
	const sync = createSync({ client, scope: 'A' })
	const source = sync.list(api.projects.list, { status: 'active' })
	const hold = source.utils.retain()
	await source.utils.awaitSync()
	const pending = sync.mutation(
		writeApi.writes.rename,
		{ id, name: 'denied', fail: true },
		{ optimistic: (edit) => edit.patch(source, id, { name: 'denied' }) },
	)
	expect(source.toArray[0]?.name).toBe('denied')
	const rejected = expect(pending).rejects.toThrow('Rename rejected')
	release()
	await rejected
	expect(source.toArray[0]?.name).toBe('before')
	hold()
	await sync.close()
})

test.each(['close', 'purge', 'refusal'] as const)(
	'%s clears a pending optimistic patch and cancels its local wait',
	async (action) => {
		const { client, id, release, net } = await setup()
		let refuse = false
		const guarded = {
			...client,
			onUpdate: ((ref, args, receive, fail) =>
				client.onUpdate(
					ref,
					args,
					(result) => {
						if (refuse) fail?.(new Error('Access refused'))
						else receive(result)
					},
					fail,
				)) satisfies ConvexClient['onUpdate'],
		}
		const sync = createSync({ client: guarded, scope: 'A' })
		const source = sync.list(api.projects.list, { status: 'active' })
		const hold = source.utils.retain()
		await source.utils.awaitSync()
		const pending = sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'pending' },
			{ optimistic: (edit) => edit.patch(source, id, { name: 'pending' }) },
		)
		const rejected = expect(pending).rejects.toThrow()
		if (action === 'close') await sync.close()
		else if (action === 'purge') await sync.purge()
		else {
			refuse = true
			await net.deliver()
		}
		await rejected
		expect(source.toArray).toEqual([])
		release()
		hold()
		await sync.close()
	},
)

test('foreign sources and grids are rejected before sending a write', async () => {
	const { client, id, release } = await setup()
	release()
	let calls = 0
	const counted = {
		...client,
		mutation: ((ref, args) => {
			calls++
			return client.mutation(ref, args)
		}) satisfies ConvexClient['mutation'],
	}
	const sync = createSync({ client: counted, scope: 'A' }),
		other = createSync({ client, scope: 'B' })
	const foreign = other.list(api.projects.list, { status: 'active' })
	const hold = foreign.utils.retain()
	await foreign.utils.awaitSync()
	await expect(
		sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'unsafe' },
			{ optimistic: (edit) => edit.patch(foreign, id, { name: 'unsafe' }) },
		),
	).rejects.toThrow('from this session')
	const grid = sync.grid(api.projects.page, { status: 'active' })
	await grid.awaitSync()
	await expect(
		sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'unsafe' },
			{ optimistic: (edit) => edit.remove(grid.collection, id) },
		),
	).rejects.toThrow('Grid writes are unsupported')
	expect(calls).toBe(0)
	grid.dispose()
	hold()
	await other.close()
	await sync.close()
})

test('optimistic insert/remove and singleton/page patches reconcile without changing the page continuation', async () => {
	const { client, id, release, reader } = await setup()
	const sync = createSync({ client, scope: 'A' })
	const list = sync.list(api.projects.list, { status: 'active' }),
		one = sync.one(api.projects.byId, { id }),
		page = sync.paginated(api.projects.page, { status: 'active' })
	const holds = [list.utils.retain(), one.utils.retain(), page.utils.retain()]
	await Promise.all([list.utils.awaitSync(), one.utils.awaitSync(), page.utils.awaitSync()])
	const original = page.toArray[0]!
	const patch = sync.mutation(
		writeApi.writes.rename,
		{ id, name: ' updated ' },
		{
			optimistic: (edit) => {
				edit.patch(list, id, { name: ' updated ' })
				edit.patch(one, 'singleton', { name: ' updated ' })
				edit.patch(page, id, { name: ' updated ' })
			},
		},
	)
	expect(one.toArray[0]?.name).toBe(' updated ')
	expect(page.toArray[0]?.page[0]?.name).toBe(' updated ')
	expect(page.toArray[0]?.continueCursor).toBe(original.continueCursor)
	release()
	await patch
	expect(one.toArray[0]?.name).toBe('updated')
	const template = (await reader.query(api.projects.byId, { id }))!
	const insert = sync.mutation(
		addRef,
		{ name: ' added ' },
		{
			optimistic: (edit) => {
				// SAFETY: temporary row id is local presentation only, never sent to Convex.
				const temporary = { ...template, _id: 'optimistic' as typeof id, name: ' added ' }
				edit.insert(list, temporary)
				edit.insert(page, temporary)
			},
		},
	)
	expect(list.toArray.map((r) => r.name)).toContain(' added ')
	expect(page.toArray[0]?.page.map((r) => r.name)).toContain(' added ')
	const added = await insert
	expect(list.toArray.map((r) => r._id)).not.toContain('optimistic')
	const remove = sync.mutation(
		dropRef,
		{ id: added },
		{
			optimistic: (edit) => {
				edit.remove(list, added)
				edit.remove(page, added)
			},
		},
	)
	expect(list.toArray.map((r) => r._id)).not.toContain(added)
	expect(page.toArray[0]?.page.map((r) => r._id)).not.toContain(added)
	await remove
	for (const hold of holds) hold()
	await sync.close()
})

test('optimistic values never reach server snapshots or satisfy historical readiness', async () => {
	const { client, id, release, net, reader } = await setup()
	const disk = createMemoryPersistence()
	const first = createSync({ client, scope: 'A', persistence: disk })
	const source = first.list(api.projects.list, { status: 'active' })
	const hold = source.utils.retain()
	await source.utils.awaitSync()
	hold()
	await first.close()
	net.pause()
	const sync = createSync({ client, scope: 'A', persistence: disk })
	const saved = sync.list(api.projects.list, { status: 'active' })
	const held = saved.utils.retain()
	await saved.preload()
	let live = false
	const ready = saved.utils.awaitSync().then(() => {
		live = true
	})
	const pending = sync.mutation(
		writeApi.writes.rename,
		{ id, name: 'private proposal' },
		{ optimistic: (edit) => edit.patch(saved, id, { name: 'private proposal' }) },
	)
	expect(saved.toArray[0]?.name).toBe('private proposal')
	expect(saved.utils.getState().status).toBe('historical')
	await Promise.resolve()
	expect(live).toBe(false)
	const reopened = createSync({
		client: transport(reader, true).client,
		scope: 'A',
		persistence: disk,
	})
	const untouched = reopened.list(api.projects.list, { status: 'active' })
	const keep = untouched.utils.retain()
	await untouched.preload()
	expect(untouched.toArray[0]?.name).toBe('before')
	await reopened.close()
	keep()
	release()
	await pending
	await ready
	expect(saved.toArray[0]?.name).toBe('private proposal')
	held()
	await sync.close()
})

test('an editor cannot escape its synchronous optimistic effect', async () => {
	const { client, id, release } = await setup()
	release()
	const sync = createSync({ client, scope: 'A' })
	const source = sync.list(api.projects.list, { status: 'active' })
	const hold = source.utils.retain()
	await source.utils.awaitSync()
	let escaped!: import('../src/sync').SyncOptimisticEditor
	await sync.mutation(
		writeApi.writes.rename,
		{ id, name: 'after' },
		{
			optimistic: (edit) => {
				escaped = edit
				edit.patch(source, id, { name: 'after' })
			},
		},
	)
	expect(() => escaped.patch(source, id, { name: 'late' })).toThrow(
		'only during its synchronous effect',
	)
	expect(source.toArray[0]?.name).toBe('after')
	hold()
	await sync.close()
})

test.each(['node', 'indexeddb', 'expo', 'sqlite'] as const)(
	'%s stores only authoritative data while a mutation is optimistic',
	async (platform) => {
		const { mkdtempSync, rmSync } = await import('node:fs')
		const { tmpdir } = await import('node:os')
		const { join } = await import('node:path')
		const directory = mkdtempSync(join(tmpdir(), 'sync-writes-'))
		let close = async () => {}
		let disk: import('../src/sync').SyncPersistence
		if (platform === 'node') {
			const { createNodeSQLitePersistence } = await import('../src/sync/node')
			const d = createNodeSQLitePersistence(join(directory, 'cache.sqlite'))
			disk = d
			close = () => d.close()
		} else if (platform === 'indexeddb') {
			const { IDBFactory } = await import('fake-indexeddb')
			const { createBrowserPersistence } = await import('../src/sync/browser')
			const d = await createBrowserPersistence({
				indexedDB: new IDBFactory(),
				name: crypto.randomUUID(),
			})
			disk = d
			close = () => d.close()
		} else {
			const { sqliteShim } = await import('./fixture-sync/sqlite-shim')
			const db = sqliteShim(join(directory, 'mobile.sqlite'))
			if (platform === 'expo')
				disk = await (await import('../src/sync/expo')).createExpoSQLitePersistence(db)
			else disk = await (await import('../src/sync/sqlite')).createSQLitePersistence(db)
			close = () => db.closeAsync()
		}
		const { client, id, release, net } = await setup()
		const sync = createSync({ client, scope: 'A', persistence: disk })
		const source = sync.list(api.projects.list, { status: 'active' })
		const hold = source.utils.retain()
		try {
			await source.utils.awaitSync()
			const before = await disk.entries('A')
			const pending = sync.mutation(
				writeApi.writes.rename,
				{ id, name: '  after  ' },
				{ optimistic: (edit) => edit.patch(source, id, { name: 'proposal' }) },
			)
			expect(source.toArray[0]?.name).toBe('proposal')
			await net.deliver()
			await source.utils.awaitSync()
			expect(await disk.read('A', before[0]!.key)).not.toContain('proposal')
			release()
			await pending
			await source.utils.awaitSync()
			expect(source.toArray[0]?.name).toBe('after')
			await sync.close()
			expect(await disk.read('A', before[0]!.key)).toContain('after')
			expect(await disk.read('A', before[0]!.key)).not.toContain('proposal')
		} finally {
			release()
			hold()
			await sync.close()
			await close()
			rmSync(directory, { recursive: true, force: true })
		}
	},
)

test('async optimistic effects reject before sending a mutation', async () => {
	const { client, id, release } = await setup()
	release()
	let sent = 0
	const sync = createSync({
		scope: 'A',
		client: {
			...client,
			mutation: ((ref, args) => {
				sent++
				return client.mutation(ref, args)
			}) satisfies ConvexClient['mutation'],
		},
	})
	const rows = sync.list(api.projects.list, { status: 'active' })
	const hold = rows.utils.retain()
	await rows.utils.awaitSync()
	await expect(
		sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'after' },
			{
				optimistic: async (edit) => {
					edit.patch(rows, id, { name: 'proposal' })
					await Promise.resolve()
				},
			},
		),
	).rejects.toThrow('must be synchronous')
	expect(sent).toBe(0)
	expect(rows.toArray[0]?.name).toBe('before')
	hold()
	await sync.close()
})

test('a refresh failure rejects even if the server mutation committed', async () => {
	const { client, id, release, reader } = await setup()
	release()
	const sync = createSync({
		scope: 'A',
		client: {
			...client,
			query: async () => {
				throw new Error('refresh offline')
			},
		},
	})
	const rows = sync.list(api.projects.list, { status: 'active' })
	const hold = rows.utils.retain()
	await rows.utils.awaitSync()
	await expect(
		sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'after' },
			{ optimistic: (edit) => edit.patch(rows, id, { name: 'proposal' }) },
		),
	).rejects.toThrow('refresh offline')
	expect(rows.toArray[0]?.name).not.toBe('proposal')
	expect((await reader.query(api.projects.byId, { id }))?.name).toBe('after')
	hold()
	await sync.close()
})

test('a confirmed write returns its result while snapshot failure remains in the recoverable ledger', async () => {
	const { client, id, release } = await setup()
	release()
	const base = createMemoryPersistence()
	let broken = false
	const sync = createSync({
		scope: 'A',
		client,
		persistence: {
			...base,
			async write(...args) {
				if (broken) throw new Error('disk full')
				return base.write(...args)
			},
		},
	})
	const rows = sync.list(api.projects.list, { status: 'active' })
	const hold = rows.utils.retain()
	await rows.utils.awaitSync()
	broken = true
	await expect(
		sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'after' },
			{ optimistic: (edit) => edit.patch(rows, id, { name: 'proposal' }) },
		),
	).resolves.toBe('after')
	await expect(rows.utils.awaitSync()).rejects.toThrow('disk full')
	expect(rows.toArray[0]?.name).toBe('after')
	expect(rows.utils.getState().persistenceError).toBeDefined()
	broken = false
	await sync.retryInvalidations()
	await rows.utils.awaitSync()
	expect(rows.utils.getState().persistenceError).toBeUndefined()
	hold()
	await sync.close()
})

test('mutation without an optimistic effect returns its server result', async () => {
	const { client, id, release } = await setup()
	release()
	const sync = createSync({ scope: 'A', client })
	expect(await sync.mutation(writeApi.writes.rename, { id, name: '  after ' })).toBe('after')
	await sync.close()
})

test('a no-argument mutation accepts omitted or empty args', async () => {
	const { client, release } = await setup()
	release()
	const sync = createSync({ client, scope: 'A' })
	const { pingRef } = await import('./fixture-sync/writes')
	expect(await sync.mutation(pingRef)).toBe('ok')
	expect(await sync.mutation(pingRef, {})).toBe('ok')
	await sync.close()
})

test('overlapping optimistic transactions settle to the server order', async () => {
	const { client, id, release } = await setup()
	const sync = createSync({ client, scope: 'A' })
	const rows = sync.list(api.projects.list, { status: 'active' })
	const hold = rows.utils.retain()
	await rows.utils.awaitSync()
	const first = sync.mutation(
		writeApi.writes.rename,
		{ id, name: ' first ' },
		{ optimistic: (edit) => edit.patch(rows, id, { name: ' first ' }) },
	)
	const second = sync.mutation(
		writeApi.writes.rename,
		{ id, name: ' second ' },
		{ optimistic: (edit) => edit.patch(rows, id, { name: ' second ' }) },
	)
	expect(rows.toArray[0]?.name).toBe(' second ')
	release()
	expect(await Promise.all([first, second])).toEqual(['first', 'second'])
	expect(rows.toArray[0]?.name).toBe('second')
	hold()
	await sync.close()
})
