// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { createLiveQueryObserver } from '@tanstack/db'
import { api, schema } from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
import { createSync, createMemoryPersistence, type SyncPersistence } from '../src/sync'

const status = { status: 'active' } as const
async function setup() {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
	})
	const id = await db.run((ctx) =>
		ctx.db.insert('projects', { name: 'first', budget: 10, status: 'active' }),
	)
	return { db, id, reader: db.withIdentity({ subject: 'Alice' }) }
}
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test('failed refusal invalidation is visible, blocks restoration and makes close reject', async () => {
	const { db, reader } = await setup()
	const base = createMemoryPersistence()
	const first = createSync({ client: transport(reader).client, scope: 'A', persistence: base })
	const saved = first.list(api.projects.list, status)
	await saved.utils.awaitSync()
	await first.close()
	const locked = new Error('disk locked')
	let failing = true
	const persistence: SyncPersistence = {
		...base,
		async remove(scope, key) {
			if (failing) throw locked
			await base.remove(scope, key)
		},
	}
	const net = transport(db, true)
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, status)
	await source.preload()
	await net.deliver()
	await expect(source.utils.awaitSync()).rejects.toThrow()
	await turn()
	expect(source.toArray).toEqual([])
	expect(source.utils.getState().persistenceError).toBe(locked)
	expect((await base.entries('A')).map((entry) => entry.key)).toContain(source.id)
	expect(await base.read('A', source.id)).toBeUndefined()
	await source.cleanup()
	net.pause()
	void source.preload().catch(() => {})
	await turn()
	expect(source.toArray).toEqual([])
	expect(source.utils.getState().status).not.toBe('historical')
	await expect(sync.close()).rejects.toBe(locked)
	failing = false
	await sync.purge()
	expect(await base.read('A', source.id)).toBeUndefined()
})

test('cursor invalidation failures reject awaitSync and close even after head recovery', async () => {
	const { reader } = await setup()
	const locked = new Error('disk locked')
	const persistence: SyncPersistence = {
		...createMemoryPersistence(),
		async remove() {
			throw locked
		},
	}
	const sync = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const page = sync.paginated(api.projects.page, status, { cursor: 'pre-rc5' })
	await page.preload()
	await expect(page.utils.awaitSync()).rejects.toBe(locked)
	expect(page.utils.getState()).toMatchObject({
		status: 'live',
		restarted: true,
		persistenceError: locked,
	})
	await expect(sync.close()).rejects.toBe(locked)
	await sync.purge()
})

test('awaitSync waits for a new authoritative answer after cleanup and historical restore', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A' })
	const source = sync.list(api.projects.list, status)
	await source.utils.awaitSync()
	await source.cleanup()
	net.pause()
	await source.preload()
	expect(source.utils.getState().status).toBe('historical')
	let settled = false
	const ready = source.utils.awaitSync().then(() => {
		settled = true
	})
	await turn()
	expect(settled).toBe(false)
	await net.deliver()
	await ready
	expect(source.utils.getState().status).toBe('live')
	await sync.close()
})

test('cleanup before an answer does not poison the next subscription readiness', async () => {
	const { reader } = await setup()
	const net = transport(reader, true)
	const sync = createSync({ client: net.client, scope: 'A' })
	const source = sync.list(api.projects.list, status)
	void source.preload().catch(() => {})
	await source.cleanup()
	const ready = source.preload()
	await net.deliver()
	await ready
	await expect(source.utils.awaitSync()).resolves.toBeUndefined()
	expect(source.utils.getState()).toMatchObject({ status: 'live', restarted: false })
	await sync.close()
})

test('cursor restart allowance is reset for each collection subscription', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A' })
	const source = sync.paginated(api.projects.page, status, { cursor: 'pre-rc5' })
	await source.utils.awaitSync()
	expect(source.utils.getState().restarted).toBe(true)
	await source.cleanup()
	await source.preload()
	await expect(source.utils.awaitSync()).resolves.toBeUndefined()
	expect(source.utils.getState()).toMatchObject({ status: 'live', restarted: true })
	expect(net.queries()).toBe(4)
	await sync.close()
})

test.each([
	['one', '42'],
	['one', '[]'],
	['list', '{"wrong":123}'],
	['list', '[42]'],
	['page', '{"wrong":123}'],
	['page', '{"page":[],"isDone":true}'],
	['page', '{"page":[42],"isDone":true,"continueCursor":""}'],
	['page', '{"page":[],"isDone":"yes","continueCursor":""}'],
	['page', '{"page":[],"isDone":true,"continueCursor":"","splitCursor":42}'],
	['page', '{"page":[],"isDone":true,"continueCursor":"","pageStatus":"wrong"}'],
])('malformed %s snapshots are absent, reported and removed: %s', async (kind, snapshot) => {
	const { reader, id } = await setup()
	const persistence = createMemoryPersistence()
	const sync = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const source =
		kind === 'one'
			? sync.one(api.projects.byId, { id })
			: kind === 'list'
				? sync.list(api.projects.list, status)
				: sync.paginated(api.projects.page, status)
	await persistence.write('A', source.id, snapshot)
	void source.preload().catch(() => {})
	await turn()
	const state = source.utils.getState()
	const rows = source.toArray
	const stored = await persistence.read('A', source.id)
	await sync.close()
	expect(rows).toEqual([])
	expect(state.status).toBe('loading')
	expect(state.persistenceError).toBeInstanceOf(Error)
	expect(stored).toBeUndefined()
})

test('canonical args reorder nested object keys and share one subscription', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A' })
	const first = sync.list(api.projects.nested, {
		filter: { status: 'active', bounds: { min: 0, max: 20 } },
	})
	const second = sync.list(api.projects.nested, {
		filter: { bounds: { max: 20, min: 0 }, status: 'active' },
	})
	await first.utils.awaitSync()
	expect(first).toBe(second)
	expect(net.active()).toBe(1)
	expect(first.size).toBe(1)
	await sync.close()
})

test('late restore after refusal cannot republish the saved preview', async () => {
	const { db } = await setup()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const persistence: SyncPersistence = {
		...createMemoryPersistence(),
		async read() {
			await gate
			return '[{"_id":"old","name":"old"}]'
		},
	}
	const sync = createSync({ client: transport(db).client, scope: 'A', persistence })
	const source = sync.list(api.projects.list, status)
	void source.preload().catch(() => {})
	await expect(source.utils.awaitSync()).rejects.toThrow('Access refused')
	release()
	await turn()
	expect(source.toArray).toEqual([])
	expect(source.utils.getState().status).toBe('error')
	await sync.close()
})

test('disposing one consumer leaves the shared source live for the other', async () => {
	const { db, id, reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A' })
	const source = sync.list(api.projects.list, status)
	const same = sync.list(api.projects.list, status)
	expect(same).toBe(source)
	const first = createLiveQueryObserver(source)
	const second = createLiveQueryObserver(same)
	const releaseFirst = first.subscribe(() => {})
	const releaseSecond = second.subscribe(() => {})
	await source.utils.awaitSync()
	first.dispose()
	expect(net.active()).toBe(1)
	await db.run((ctx) => ctx.db.patch('projects', id, { name: 'updated' }))
	await net.deliver()
	expect(second.getSnapshot().data).toMatchObject([{ name: 'updated' }])
	releaseFirst()
	releaseSecond()
	second.dispose()
	await sync.close()
})

test('watchQuery delivery handles unanswered initial state, live updates and refusal', async () => {
	const { db, reader, id } = await setup()
	const net = transport(reader, true)
	const sync = createSync({ client: net.watchClient, scope: 'A' })
	const source = sync.list(api.projects.list, status)
	const ready = source.preload()
	net.emitInitialEmpty()
	expect(source.utils.getState().status).toBe('loading')
	await net.deliver()
	await ready
	await source.utils.awaitSync()
	expect(source.toArray[0]?.name).toBe('first')
	await db.run((ctx) => ctx.db.delete('projects', id))
	await net.deliver()
	expect(source.toArray).toEqual([])
	await sync.close()
	expect(net.active()).toBe(0)
	const refused = transport(db)
	const next = createSync({ client: refused.watchClient, scope: 'A' })
	const denied = next.list(api.projects.list, status)
	await expect(denied.utils.awaitSync()).rejects.toThrow('Access refused')
	expect(denied.toArray).toEqual([])
	await next.close()
})

test('flat reads share identity across fresh getKey closures and keep the first key policy', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'flat-api' })
	const first = sync.list(api.projects.names, {}, { getKey: (row) => row.ref })
	const same = sync.list(api.projects.names, {}, { getKey: (row) => `changed:${row.ref}` })
	expect(same).toBe(first)
	await first.utils.awaitSync()
	const row = first.toArray[0]!
	expect(first.get(row.ref)).toEqual(row)
	expect(first.get(`changed:${row.ref}`)).toBeUndefined()
	const versioned = sync.list(
		api.projects.names,
		{},
		{
			version: 'changed-keys',
			getKey: (row) => `changed:${row.ref}`,
		},
	)
	expect(versioned).not.toBe(first)
	await versioned.utils.awaitSync()
	expect(versioned.get(`changed:${row.ref}`)).toMatchObject({ ref: row.ref, name: row.name })
	const summary = sync.one(api.projects.summary)
	expect(summary).toBe(sync.one(api.projects.summary, {}))
	await summary.utils.awaitSync()
	expect(summary.toArray).toHaveLength(1)
	await sync.close()
})

test('flat exact pages normalize defaults and separate identity options', async () => {
	const { reader } = await setup()
	const sync = createSync({ client: transport(reader).client, scope: 'flat-page' })
	const page = sync.paginated(api.projects.page, status)
	expect(page).toBe(
		sync.paginated(api.projects.page, { ...status }, { pageSize: 25, cursor: null }),
	)
	for (const options of [{ pageSize: 2 }, { cursor: 'other' }, { version: 'v2' }, { order: 'new' }])
		expect(sync.paginated(api.projects.page, status, options)).not.toBe(page)
	await page.utils.awaitSync()
	expect(page.toArray[0]?.page).toHaveLength(1)
	await sync.close()
})
