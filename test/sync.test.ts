// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNodeSQLitePersistence } from '../src/sync/node'
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { createLiveQueryObserver } from '@tanstack/db'
import { api, schema } from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
import { createSync, createMemoryPersistence, type SyncPersistence } from '../src/sync'

function backend() {
	return convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
	})
}
const status = { status: 'active' } as const
async function setup() {
	const db = backend()
	const id = await db.run((ctx) =>
		ctx.db.insert('projects', { name: 'first', budget: 10, status: 'active' }),
	)
	return { db, id, reader: db.withIdentity({ subject: 'Alice' }) }
}

test('warm list restores before server delivery, shares canonical args, and accepts deletion in place', async () => {
	const { db, reader, id } = await setup()
	const persistence = createMemoryPersistence()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'dev/A/grants', persistence })
	const source = sync.list(api.projects.list, status)
	expect(source).toBe(sync.list(api.projects.list, { ...status }))
	const observer = createLiveQueryObserver(source)
	await source.preload()
	await source.utils.awaitSync()
	expect(source.utils.getState().status).toBe('live')
	expect(observer.getSnapshot().data).toHaveLength(1)
	await sync.close()
	await db.run((ctx) => ctx.db.delete('projects', id))
	const delayed = transport(reader, true)
	const resumed = createSync({ client: delayed.client, scope: 'dev/A/grants', persistence })
	const warm = resumed.list(api.projects.list, status)
	const view = createLiveQueryObserver(warm)
	await warm.preload()
	expect(view.getSnapshot().data).toHaveLength(1)
	expect(warm.utils.getState().status).toBe('historical')
	await delayed.deliver()
	await warm.utils.awaitSync()
	expect(view.getSnapshot().data).toEqual([])
	expect(warm.utils.getState()).toMatchObject({ status: 'live', empty: true })
	await resumed.close()
})

test('cold start and known empty are distinct, including restored empty results', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const net = transport(reader, true)
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, { status: 'archived' })
	const ready = source.preload()
	await Promise.resolve()
	expect(source.utils.getState().status).toBe('loading')
	expect(source.isReady()).toBe(false)
	await net.deliver()
	await ready
	await source.utils.awaitSync()
	expect(source.utils.getState()).toMatchObject({ status: 'live', empty: true })
	await sync.close()
	const warm = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const empty = warm.list(api.projects.list, { status: 'archived' })
	await empty.preload()
	expect(empty.utils.getState()).toMatchObject({ status: 'historical', empty: true })
	await warm.close()
})

test('a late disk restore never overwrites a newer server result', async () => {
	const { reader } = await setup()
	const base = createMemoryPersistence()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const disk: SyncPersistence = {
		...base,
		async read() {
			await gate
			return '[{"_id":"old","name":"old"}]'
		},
	}
	const sync = createSync({ client: transport(reader).client, scope: 'A', persistence: disk })
	const source = sync.list(api.projects.list, status)
	await source.preload()
	expect(source.toArray[0]?.name).toBe('first')
	release()
	await source.utils.awaitSync()
	expect(source.toArray[0]?.name).toBe('first')
	await sync.close()
})

test('exact eager pages preserve metadata and are not truncated by an unanswered initial subscription', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const first = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const page = first.paginated(api.projects.page, status, { pageSize: 2 })
	await page.preload()
	await page.utils.awaitSync()
	const saved = page.toArray[0]
	await first.close()
	const net = transport(reader, true)
	const second = createSync({ client: net.client, scope: 'A', persistence })
	const restored = second.paginated(api.projects.page, status, { pageSize: 2 })
	await restored.preload()
	net.emitInitialEmpty()
	expect(restored.toArray).toEqual([saved])
	expect(restored.utils.getState().status).toBe('historical')
	await net.deliver()
	expect(restored.toArray).toEqual([saved])
	await second.close()
})

test('scope isolation and purge remove active and stored rows', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const sync = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, status)
	await source.preload()
	await source.utils.awaitSync()
	await sync.close()
	const net = transport(reader, true)
	const other = createSync({ client: net.client, scope: 'B', persistence })
	const cold = other.list(api.projects.list, status)
	void cold.preload().catch(() => {})
	await Promise.resolve()
	expect(cold.toArray).toEqual([])
	await other.close()
	const current = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const warm = current.list(api.projects.list, status)
	await warm.preload()
	await current.purge()
	expect(warm.toArray).toEqual([])
	const reopened = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const missing = reopened.list(api.projects.list, status)
	void missing.preload().catch(() => {})
	await Promise.resolve()
	expect(missing.isReady()).toBe(false)
	await reopened.close()
})

test('a refused query hides and deletes the saved preview', async () => {
	const { db, reader } = await setup()
	const persistence = createMemoryPersistence()
	const first = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const list = first.list(api.projects.list, status)
	await list.preload()
	await list.utils.awaitSync()
	await first.close()
	const net = transport(db, true)
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, status)
	await source.preload()
	expect(source.size).toBe(1)
	await net.deliver()
	await expect(source.utils.awaitSync()).rejects.toThrow('Access refused')
	expect(source.toArray).toEqual([])
	expect(source.utils.getState().status).toBe('error')
	await sync.close()
	const next = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const cold = next.list(api.projects.list, status)
	void cold.preload().catch(() => {})
	await Promise.resolve()
	expect(cold.isReady()).toBe(false)
	await next.close()
})

test('a stale or foreign cursor drops the stored page and restarts from the head', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const page = sync.paginated(api.projects.page, status, { pageSize: 2, cursor: 'pre-rc5' })
	await page.preload()
	await page.utils.awaitSync()
	expect(page.toArray[0]?.page[0]?.name).toBe('first')
	expect(page.utils.getState()).toMatchObject({ status: 'live', restarted: true })
	expect(net.queries()).toBe(2)
	await sync.close()
})

test('closing a scope fences disk reads already in flight', async () => {
	const { reader } = await setup()
	const base = createMemoryPersistence()
	let release!: () => void
	let loaded!: () => void
	const started = new Promise<void>((resolve) => {
		loaded = resolve
	})
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const persistence: SyncPersistence = {
		...base,
		async read() {
			loaded()
			await gate
			return '[{"_id":"old","name":"old"}]'
		},
	}
	const net = transport(reader, true)
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, status)
	void source.preload().catch(() => {})
	await started
	await sync.close()
	release()
	await Promise.resolve()
	await Promise.resolve()
	expect(source.toArray).toEqual([])
	expect(net.active()).toBe(0)
	expect(source.utils.getState().status).toBe('closed')
})

test('singleton slots, projected keys and live null keep their inferred shapes', async () => {
	const { db, reader, id } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A' })
	const one = sync.one(api.projects.byId, { id })
	const observer = createLiveQueryObserver(one)
	const names = sync.list(api.projects.names, {}, { getKey: (row) => row.ref })
	const summary = sync.one(api.projects.summary, {})
	await Promise.all([one.preload(), names.preload(), summary.preload()])
	expect(observer.getSnapshot().data).toMatchObject({ name: 'first' })
	expect(names.get(id)?.name).toBe('first')
	expect(summary.toArray[0]?.count).toBe(1)
	await db.run((ctx) => ctx.db.delete('projects', id))
	await net.deliver()
	expect(observer.getSnapshot().data).toBeUndefined()
	expect(one.utils.getState()).toMatchObject({ status: 'live', empty: true })
	observer.dispose()
	await sync.close()
})

test('an exhausted empty page has a known empty state', async () => {
	const { reader } = await setup()
	const sync = createSync({ client: transport(reader).client, scope: 'A' })
	const page = sync.paginated(api.projects.page, { status: 'archived' })
	await page.preload()
	expect(page.utils.getState()).toMatchObject({ status: 'live', empty: true })
	expect(page.toArray[0]?.isDone).toBe(true)
	await sync.close()
})

test('a persisted page with a cursor sealed for another viewer is dropped before head recovery', async () => {
	const { db, reader } = await setup()
	await db.run((ctx) => ctx.db.insert('projects', { name: 'second', budget: 20, status: 'active' }))
	const saved = await reader.query(api.projects.page, {
		...status,
		paginationOpts: { cursor: null, numItems: 1 },
	})
	const persistence = createMemoryPersistence()
	const net = transport(db.withIdentity({ subject: 'Bob' }), true)
	const sync = createSync({ client: net.client, scope: 'Bob', persistence })
	const page = sync.paginated(api.projects.page, status, {
		pageSize: 1,
		cursor: saved.continueCursor,
	})
	await persistence.write('Bob', page.id, JSON.stringify(saved))
	await page.preload()
	expect(page.utils.getState().status).toBe('historical')
	await net.deliver()
	await page.utils.awaitSync()
	expect(page.utils.getState().restarted).toBe(true)
	expect(page.toArray[0]?.page[0]?.name).toBe('first')
	expect(await persistence.read('Bob', page.id)).toBeUndefined()
	await sync.close()
})

test('file-backed SQLite restores list, singleton and exact page across independent sessions', async () => {
	const { db, reader, id } = await setup()
	const directory = mkdtempSync(join(tmpdir(), 'cvx-sync-restart-'))
	const path = join(directory, 'cache.sqlite')
	function open(paused: boolean) {
		const persistence = createNodeSQLitePersistence(path)
		const net = transport(reader, paused)
		const sync = createSync({ client: net.client, scope: 'A', persistence })
		return {
			sync,
			net,
			list: sync.list(api.projects.list, status),
			one: sync.one(api.projects.byId, { id }),
			page: sync.paginated(api.projects.page, status, { pageSize: 2 }),
			async close() {
				await sync.close()
				await persistence.close()
			},
		}
	}
	try {
		const first = open(false)
		await Promise.all([first.list.preload(), first.one.preload(), first.page.preload()])
		await Promise.all([
			first.list.utils.awaitSync(),
			first.one.utils.awaitSync(),
			first.page.utils.awaitSync(),
		])
		await first.close()
		await db.run((ctx) => ctx.db.delete('projects', id))
		const second = open(true)
		await Promise.all([second.list.preload(), second.one.preload(), second.page.preload()])
		expect(second.list.size).toBe(1)
		expect(second.one.size).toBe(1)
		expect(second.page.toArray[0]?.page).toHaveLength(1)
		await second.net.deliver()
		await Promise.all([
			second.list.utils.awaitSync(),
			second.one.utils.awaitSync(),
			second.page.utils.awaitSync(),
		])
		await second.close()
		const third = open(true)
		await Promise.all([third.list.preload(), third.one.preload(), third.page.preload()])
		expect(third.list.size).toBe(0)
		expect(third.one.size).toBe(0)
		expect(third.page.toArray[0]?.page).toEqual([])
		expect(third.one.utils.getState().status).toBe('historical')
		await third.close()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('purge waits for an already running close before deleting queued snapshots', async () => {
	const { reader } = await setup()
	const base = createMemoryPersistence()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	let writing!: () => void
	const writeStarted = new Promise<void>((resolve) => {
		writing = resolve
	})
	let purged = false
	const persistence: SyncPersistence = {
		...base,
		async write(scope, key, value, policy) {
			writing()
			await gate
			return base.write(scope, key, value, policy)
		},
		async purge(scope) {
			purged = true
			await base.purge(scope)
		},
	}
	const sync = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, status)
	await source.preload()
	await writeStarted
	const closing = sync.close()
	const purging = sync.purge()
	await new Promise((resolve) => setTimeout(resolve, 0))
	const purgedBeforeWrite = purged
	release()
	await Promise.all([closing, purging])
	expect(purgedBeforeWrite).toBe(false)
	const resumed = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const missing = resumed.list(api.projects.list, status)
	void missing.preload().catch(() => {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(missing.utils.getState().status).toBe('loading')
	await resumed.close()
})

test('close marks unstarted collections closed', async () => {
	const { reader } = await setup()
	const sync = createSync({ client: transport(reader, true).client, scope: 'A' })
	const source = sync.list(api.projects.list, status)
	await sync.close()
	expect(source.utils.getState().status).toBe('closed')
})

test('subscription getters retain their snapshot until observable state changes', async () => {
	const { reader, id } = await setup()
	const sync = createSync({ client: transport(reader).client, scope: 'snapshots' })
	expect(sync.getWriteState()).toBe(sync.getWriteState())
	const sources = [
		sync.one(api.projects.byId, { id }),
		sync.list(api.projects.list, status),
		sync.paginated(api.projects.page, status),
	]
	for (const source of sources) {
		expect(source.utils.getState()).toBe(source.utils.getState())
		await source.preload()
		await source.utils.awaitSync()
		expect(source.utils.getState()).toBe(source.utils.getState())
	}
	const grid = sync.grid(api.projects.page, status)
	await grid.awaitSync()
	expect(grid.getState()).toBe(grid.getState())
	const frame = grid.getFrame()
	await grid.awaitSync()
	expect(grid.getFrame()).toBe(frame)
	await sync.close()
})

test('state subscribers observe saved rows and their historical badge together', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const first = createSync({ client: transport(reader).client, scope: 'state-events', persistence })
	await first.list(api.projects.list, status).utils.awaitSync()
	await first.close()
	const net = transport(reader, true)
	const sync = createSync({ client: net.client, scope: 'state-events', persistence })
	const list = sync.list(api.projects.list, status)
	const seen: { state: string; rows: number }[] = []
	const release = list.utils.subscribeState(() =>
		seen.push({ state: list.utils.getState().status, rows: list.toArray.length }),
	)
	await list.preload()
	expect(seen).toContainEqual({ state: 'historical', rows: 1 })
	await net.deliver()
	await list.utils.awaitSync()
	expect(seen).toContainEqual({ state: 'live', rows: 1 })
	expect(seen.some(({ state, rows }) => state === 'loading' && rows > 0)).toBe(false)
	release()
	await sync.close()
})

test('connection loss makes server rows stale until another authoritative delivery, for sources and grids', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	let connected = true
	const listeners = new Set<() => void>()
	const sync = createSync({
		client: {
			...net.client,
			connectionState: () => ({ isWebSocketConnected: connected }),
			subscribeToConnectionState: (listener) => {
				listeners.add(listener)
				return () => {
					listeners.delete(listener)
				}
			},
		},
		scope: 'connectivity',
	})
	const list = sync.list(api.projects.list, status)
	const grid = sync.grid(api.projects.page, status)
	await list.utils.awaitSync()
	await grid.awaitSync()
	const states: string[] = []
	list.utils.subscribeState(() => states.push(list.utils.getState().status))
	const gridStates: string[] = []
	grid.subscribeState(() => gridStates.push(grid.getState().status))
	const writeSnapshot = sync.getWriteState()
	connected = false
	for (const listener of listeners) listener()
	expect(sync.getWriteState()).not.toBe(writeSnapshot)
	const offlineSnapshot = sync.getWriteState()
	for (const listener of listeners) listener()
	expect(sync.getWriteState()).toBe(offlineSnapshot)
	expect(list.utils.getState().status).toBe('stale')
	expect(grid.getState().status).toBe('stale')
	expect(list.toArray).toHaveLength(1)
	expect(grid.getFrame()?.page).toHaveLength(1)
	connected = true
	for (const listener of listeners) listener()
	expect(list.utils.getState().status).toBe('stale')
	expect(grid.getState().status).toBe('stale')
	await net.deliver()
	expect(list.utils.getState().status).toBe('live')
	expect(grid.getState().status).toBe('live')
	expect(states).toContain('stale')
	expect(gridStates).toContain('stale')
	await grid.dispose()
	connected = false
	for (const listener of listeners) listener()
	await net.deliver(true) // the cached shared head receives while no viewport is mounted
	connected = true
	for (const listener of listeners) listener()
	const resumed = sync.grid(api.projects.page, status)
	await resumed.preload()
	expect(resumed.getState().status).toBe('stale')
	await sync.close()
	expect(listeners.size).toBe(0)
})

test('grid state subscriptions publish historical and live frames together and unsubscribe', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const seed = createSync({ client: transport(reader).client, scope: 'grid-state', persistence })
	await seed.grid(api.projects.page, status).awaitSync()
	await seed.close()
	const net = transport(reader, true)
	const sync = createSync({ client: net.client, scope: 'grid-state', persistence })
	const grid = sync.grid(api.projects.page, status)
	const seen: { status: string; rows: number }[] = []
	const sample = () =>
		seen.push({
			status: grid.getState().status,
			rows: grid.collection.toArray[0]?.page.length ?? 0,
		})
	const release = grid.subscribeState(sample)
	const changes = grid.collection.subscribeChanges(sample)
	await grid.preload()
	expect(seen).toContainEqual({ status: 'historical', rows: 1 })
	await net.deliver()
	await grid.awaitSync()
	expect(seen).toContainEqual({ status: 'live', rows: 1 })
	expect(seen.some(({ status, rows }) => status === 'loading' && rows > 0)).toBe(false)
	release()
	changes.unsubscribe()
	const count = seen.length
	await grid.dispose()
	expect(seen).toHaveLength(count)
	await sync.close()
})

test('state subscribers see durable errors and recovery without a row change', async () => {
	const { reader } = await setup()
	const base = createMemoryPersistence()
	const failure = new Error('storage unavailable')
	let fail = true
	const net = transport(reader)
	const sync = createSync({
		client: net.client,
		scope: 'state-storage',
		persistence: {
			...base,
			async write(...args) {
				if (fail) throw failure
				return base.write(...args)
			},
		},
	})
	const list = sync.list(api.projects.list, status)
	const errors: unknown[] = []
	const release = list.utils.subscribeState(() =>
		errors.push(list.utils.getState().persistenceError),
	)
	await expect(list.utils.awaitSync()).rejects.toThrow('storage unavailable')
	expect(errors).toContain(failure)
	const snapshot = list.utils.getState()
	expect(list.utils.getState()).toBe(snapshot)
	fail = false
	await net.deliver()
	await list.utils.awaitSync()
	expect(errors.at(-1)).toBeUndefined()
	expect(list.utils.getState()).not.toBe(snapshot)
	release()
	await sync.close()
})
