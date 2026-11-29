import { snapshotRefusalIdentity } from '../src/sync'
// @vitest-environment node
import { writeFileSync } from 'node:fs'
import { expect, test, vi } from 'vite-plus/test'
import { createLiveQueryObserver } from '@tanstack/db'
import { convexTest } from 'convex-test'
import { api, schema } from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
import { createSync, createMemoryPersistence, createMemoryInvalidationChannel } from '../src/sync'

const args = { status: 'active' } as const
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
async function setup() {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
	})
	const id = await db.run((ctx) =>
		ctx.db.insert('projects', { name: 'first', budget: 1, status: 'active' }),
	)
	return { db, id, reader: db.withIdentity({ subject: 'Alice' }) }
}

test('memory-only calls and the session default never write or restore snapshots', async () => {
	const { reader, id } = await setup()
	const persistence = createMemoryPersistence()
	const sync = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const publicRows = sync.list(api.projects.list, args)
	await publicRows.utils.awaitSync()
	const secret = sync.list(api.projects.list, args, { persist: false })
	await secret.utils.awaitSync()
	await sync.one(api.projects.byId, { id }, { persist: false }).utils.awaitSync()
	await sync.paginated(api.projects.page, args, { persist: false }).utils.awaitSync()
	await sync.grid(api.projects.page, args, { persist: false }).awaitSync()
	expect(await persistence.read('A', secret.id)).toBeUndefined()
	expect(await persistence.entries('A')).toHaveLength(1)
	await sync.close()
	const net = transport(reader, true)
	const memoryOnly = createSync({ client: net.client, scope: 'A', persistence, persist: false })
	const cold = memoryOnly.list(api.projects.list, args)
	void cold.preload().catch(() => {})
	await turn()
	expect(cold.toArray).toEqual([])
	await net.deliver()
	await cold.utils.awaitSync()
	expect(await persistence.entries('A')).toHaveLength(1)
	await memoryOnly.close()
})

test('expired snapshots are absent offline and removed with their metadata', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	let now = 10
	const first = createSync({
		client: transport(reader).client,
		scope: 'A',
		persistence,
		now: () => now,
		retention: { ttlMs: 5 },
	})
	const saved = first.list(api.projects.list, args)
	await saved.utils.awaitSync()
	await first.close()
	now = 16
	const next = createSync({
		client: transport(reader, true).client,
		scope: 'A',
		persistence,
		now: () => now,
		retention: { ttlMs: 5 },
	})
	const cold = next.list(api.projects.list, args)
	void cold.preload().catch(() => {})
	await turn()
	await turn()
	expect(cold.toArray).toEqual([])
	expect(await persistence.read('A', saved.id)).toBeUndefined()
	expect(await persistence.entries('A')).toEqual([])
	await next.close()
})

test('oversized live results stay usable but invalidate the previous saved result and report admission', async () => {
	const { db, reader, id } = await setup()
	const persistence = createMemoryPersistence()
	const net = transport(reader)
	const sync = createSync({
		client: net.client,
		scope: 'A',
		persistence,
		retention: { maxEntryBytes: 300 },
	})
	const source = sync.list(api.projects.list, args)
	await source.utils.awaitSync()
	expect(await persistence.read('A', source.id)).toBeDefined()
	await db.run((ctx) => ctx.db.patch('projects', id, { name: 'x'.repeat(500) }))
	await net.deliver()
	await source.utils.awaitSync()
	expect(source.toArray[0]!.name).toHaveLength(500)
	expect(source.utils.getState().persistenceError).toMatchObject({
		message: 'Snapshot exceeds the retention budget',
	})
	expect(await persistence.read('A', source.id)).toBeUndefined()
	expect(await persistence.entries('A')).toEqual([])
	await sync.close()
})

test('failed identity deletion leaves a durable marker and a reopened session retries before restore', async () => {
	const { db, reader } = await setup()
	const base = createMemoryPersistence()
	let locked = false
	const persistence = {
		...base,
		async remove(scope: string, key: string) {
			if (locked) throw new Error('locked')
			await base.remove(scope, key)
		},
	}
	const saved = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const source = saved.list(api.projects.list, args)
	await source.utils.awaitSync()
	await saved.close()
	locked = true
	const refused = createSync({ client: transport(db).client, scope: 'A', persistence })
	await expect(refused.list(api.projects.list, args).utils.awaitSync()).rejects.toThrow('locked')
	await expect(refused.close()).rejects.toThrow('locked')
	expect(await base.pending('A')).toEqual([snapshotRefusalIdentity(source.id), source.id])
	const net = transport(reader, true)
	const reopened = createSync({ client: net.client, scope: 'A', persistence })
	const cold = reopened.list(api.projects.list, args)
	void cold.preload().catch(() => {})
	await turn()
	expect(cold.toArray).toEqual([])
	expect(cold.utils.getState().persistenceError).toMatchObject({ message: 'locked' })
	locked = false
	await reopened.retryInvalidations()
	expect(await base.pending('A')).toEqual([snapshotRefusalIdentity(source.id)])
	expect(await base.read('A', source.id)).toBeUndefined()
	await net.deliver()
	await cold.utils.awaitSync()
	await reopened.close()
})

test('failed scope purge is explicitly retried and is retried automatically on reopen', async () => {
	const { reader } = await setup()
	const base = createMemoryPersistence()
	let locked = true
	const persistence = {
		...base,
		async purge(scope: string) {
			if (locked) throw new Error('purge locked')
			await base.purge(scope)
		},
	}
	await base.write('B', 'keep', 'other scope')
	const first = createSync({ client: transport(reader).client, scope: 'A', persistence })
	const saved = first.list(api.projects.list, args)
	await saved.utils.awaitSync()
	await expect(first.purge()).rejects.toThrow('purge locked')
	expect(await base.pending('A')).toEqual([null])
	locked = false
	await first.retryInvalidations()
	expect(await base.entries('A')).toEqual([])
	expect(await base.pending('A')).toEqual([])
	// Simulate another interrupted purge, then let session-open recovery perform it.
	await base.write('A', saved.id, '[{"_id":"stale"}]')
	await base.mark('A', null)
	const next = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const cold = next.list(api.projects.list, args)
	void cold.preload().catch(() => {})
	await turn()
	await turn()
	expect(cold.toArray).toEqual([])
	expect(await base.entries('A')).toEqual([])
	expect(await base.pending('A')).toEqual([])
	expect(await base.read('B', 'keep')).toBe('other scope')
	await next.close()
})

test('refusal and purge clear sibling sessions immediately without crossing scopes', async () => {
	const { db, reader } = await setup()
	const persistence = createMemoryPersistence()
	const channel = createMemoryInvalidationChannel()
	const owner = createSync({ client: transport(reader).client, scope: 'A', persistence, channel })
	const rows = owner.list(api.projects.list, args)
	const grid = owner.grid(api.projects.page, args)
	await rows.utils.awaitSync()
	await grid.awaitSync()
	const otherScope = createSync({
		client: transport(reader).client,
		scope: 'B',
		persistence,
		channel,
	})
	const otherRows = otherScope.list(api.projects.list, args)
	await otherRows.utils.awaitSync()
	const refused = createSync({ client: transport(db).client, scope: 'A', persistence, channel })
	await expect(refused.list(api.projects.list, args).utils.awaitSync()).rejects.toThrow()
	await turn()
	expect(rows.toArray).toEqual([])
	// An exact-list refusal affects only its identity, not a different grid.
	expect(grid.getFrame()!.page).toHaveLength(1)
	expect(otherRows.toArray).toHaveLength(1)
	await refused.purge()
	await turn()
	expect(grid.getFrame()).toBeUndefined()
	await expect(grid.awaitSync()).rejects.toThrow()
	expect(otherRows.toArray).toHaveLength(1)
	await owner.close()
	await otherScope.close()
})

test('last lease release keeps a warm source inside grace and restores a fresh source outside it', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A', persistence, idleMs: 20 })
	vi.useFakeTimers()
	try {
		const first = sync.list(api.projects.list, args)
		const release = first.utils.retain()
		await first.utils.awaitSync()
		release()
		release() // each consumer releases once, even if its cleanup runs twice
		await vi.advanceTimersByTimeAsync(19)
		const second = sync.list(api.projects.list, args)
		const leave = second.utils.retain()
		expect(second).toBe(first)
		await vi.advanceTimersByTimeAsync(30)
		expect(net.active()).toBe(1)
		leave()
		await vi.advanceTimersByTimeAsync(20)
		expect(net.active()).toBe(0)
		expect(sync.getStats()).toEqual({ sources: 0, grids: 0 })
		net.pause()
		const fresh = sync.list(api.projects.list, args)
		const finish = fresh.utils.retain()
		expect(fresh).not.toBe(first)
		await fresh.preload()
		expect(fresh.utils.getState().status).toBe('historical')
		expect(fresh.toArray).toHaveLength(1)
		finish()
		await vi.advanceTimersByTimeAsync(20)
		expect(sync.getStats().sources).toBe(0)
	} finally {
		await sync.close()
		vi.useRealTimers()
	}
})

test('all disposed grid viewports release their shared head and family after idle grace', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A', idleMs: 20 })
	vi.useFakeTimers()
	try {
		const first = sync.grid(api.projects.page, args)
		const second = sync.grid(api.projects.page, args)
		await first.awaitSync()
		await second.awaitSync()
		await first.dispose()
		await vi.advanceTimersByTimeAsync(25)
		expect(net.active()).toBe(1)
		await second.dispose()
		await vi.advanceTimersByTimeAsync(19)
		const returning = sync.grid(api.projects.page, args)
		await returning.awaitSync()
		expect(net.active()).toBe(1)
		await returning.dispose()
		await vi.advanceTimersByTimeAsync(20)
		expect(net.active()).toBe(0)
		expect(sync.getStats()).toEqual({ sources: 0, grids: 0 })
	} finally {
		await sync.close()
		vi.useRealTimers()
	}
})

test('TanStack subscribers hold the shared collection until the final observer disposes', async () => {
	const { reader } = await setup()
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A', idleMs: 20 })
	vi.useFakeTimers()
	try {
		const source = sync.list(api.projects.list, args)
		const first = createLiveQueryObserver(source)
		const second = createLiveQueryObserver(source)
		first.subscribe(() => {})
		second.subscribe(() => {})
		await source.utils.awaitSync()
		first.dispose()
		await vi.advanceTimersByTimeAsync(50)
		expect(net.active()).toBe(1)
		expect(second.getSnapshot().data).toHaveLength(1)
		second.dispose()
		await vi.advanceTimersByTimeAsync(20)
		expect(net.active()).toBe(0)
		expect(sync.getStats().sources).toBe(0)
	} finally {
		await sync.close()
		vi.useRealTimers()
	}
})

test('sequential argument leases bound registries, watches, entries and serialized bytes', async () => {
	const { reader } = await setup()
	const persistence = createMemoryPersistence()
	const net = transport(reader)
	const sync = createSync({
		client: net.client,
		scope: 'A',
		persistence,
		idleMs: 1,
		retention: { maxEntries: 3, maxBytes: 600, maxEntryBytes: 300 },
	})
	vi.useFakeTimers()
	let peakSources = 0,
		peakWatches = 0,
		peakEntries = 0,
		peakBytes = 0
	try {
		for (let min = 0; min < 24; min++) {
			const source = sync.list(api.projects.nested, {
				filter: { status: 'active', bounds: { min: min / 100, max: 10 } },
			})
			const release = source.utils.retain()
			await source.utils.awaitSync()
			const entries = await persistence.entries('A')
			peakSources = Math.max(peakSources, sync.getStats().sources)
			peakWatches = Math.max(peakWatches, net.active())
			peakEntries = Math.max(peakEntries, entries.length)
			peakBytes = Math.max(
				peakBytes,
				entries.reduce((sum, entry) => sum + entry.bytes, 0),
			)
			release()
			await vi.advanceTimersByTimeAsync(1)
			expect(sync.getStats()).toEqual({ sources: 0, grids: 0 })
			expect(net.active()).toBe(0)
		}
		expect(peakSources).toBe(1)
		expect(peakWatches).toBe(1)
		expect(peakEntries).toBe(3)
		expect(peakBytes).toBeLessThanOrEqual(600)
		writeFileSync(
			'/tmp/sync/phase4-measure.json',
			JSON.stringify({
				argSets: 24,
				peakSources,
				peakWatches,
				peakEntries,
				peakBytes,
				final: sync.getStats(),
				active: net.active(),
			}),
		)
	} finally {
		await sync.close()
		vi.useRealTimers()
	}
})

test('an idle release during a write cannot tear down a replacement or overwrite its newer snapshot', async () => {
	const { db, reader, id } = await setup()
	const base = createMemoryPersistence()
	let unlock!: () => void
	let entered!: () => void
	const waiting = new Promise<void>((resolve) => {
		entered = resolve
	})
	const gate = new Promise<void>((resolve) => {
		unlock = resolve
	})
	let delay = true
	const persistence = {
		...base,
		async write(...input: Parameters<typeof base.write>) {
			if (delay) {
				entered()
				await gate
			}
			return base.write(...input)
		},
	}
	const net = transport(reader)
	const sync = createSync({ client: net.client, scope: 'A', persistence, idleMs: 20 })
	vi.useFakeTimers()
	try {
		const old = sync.list(api.projects.list, args)
		const release = old.utils.retain()
		await old.preload()
		await waiting
		release()
		await vi.advanceTimersByTimeAsync(20)
		expect(net.active()).toBe(0)
		const next = sync.list(api.projects.list, args)
		const finish = next.utils.retain()
		await next.preload()
		await db.run((ctx) => ctx.db.patch('projects', id, { name: 'newer' }))
		await net.deliver()
		delay = false
		unlock()
		await next.utils.awaitSync()
		await net.deliverLate()
		expect(next.toArray[0]!.name).toBe('newer')
		expect(await base.read('A', next.id)).toContain('newer')
		expect(sync.getStats().sources).toBe(1)
		expect(net.active()).toBe(1)
		expect(() => old.utils.retain()).toThrow('released')
		finish()
		await vi.advanceTimersByTimeAsync(20)
		expect(sync.getStats().sources).toBe(0)
	} finally {
		unlock()
		await sync.close()
		vi.useRealTimers()
	}
})

test('a refusal broadcasts before an in-flight write or an idle release can delay invalidation', async () => {
	const { db, reader } = await setup()
	const base = createMemoryPersistence()
	const channel = createMemoryInvalidationChannel()
	const sibling = createSync({
		client: transport(reader).client,
		scope: 'A',
		persistence: base,
		channel,
	})
	const preview = sibling.list(api.projects.list, args)
	await preview.utils.awaitSync()
	let unlock!: () => void
	let entered!: () => void
	const waiting = new Promise<void>((resolve) => {
		entered = resolve
	})
	const gate = new Promise<void>((resolve) => {
		unlock = resolve
	})
	const persistence = {
		...base,
		async write(...input: Parameters<typeof base.write>) {
			entered()
			await gate
			return base.write(...input)
		},
	}
	const request = { query: reader.query }
	const net = transport(request)
	const sync = createSync({ client: net.client, scope: 'A', persistence, channel, idleMs: 20 })
	vi.useFakeTimers()
	try {
		const source = sync.list(api.projects.list, args)
		const release = source.utils.retain()
		await source.preload()
		await waiting
		request.query = db.query // an authoritative refusal while the disk write is held
		await net.deliver()
		expect(source.toArray).toEqual([])
		expect(preview.toArray).toEqual([])
		release()
		await vi.advanceTimersByTimeAsync(20)
		unlock()
		await expect(source.utils.awaitSync()).rejects.toThrow()
		await sync.close()
		await sibling.close()
		expect(await base.read('A', source.id)).toBeUndefined()
		expect(await base.pending('A')).toEqual([snapshotRefusalIdentity(source.id)])
		expect(net.active()).toBe(0)
	} finally {
		unlock()
		await sync.close()
		await sibling.close()
		vi.useRealTimers()
	}
})

test('a refused grid durably marks both head identities before either deletion can fail', async () => {
	const { db, reader } = await setup()
	const base = createMemoryPersistence()
	const saved = createSync({ client: transport(reader).client, scope: 'A', persistence: base })
	await saved.grid(api.projects.page, args).awaitSync()
	await saved.close()
	let locked = true
	const persistence = {
		...base,
		async remove(scope: string, key: string) {
			if (locked) throw new Error('locked')
			await base.remove(scope, key)
		},
	}
	const refused = createSync({ client: transport(db).client, scope: 'A', persistence })
	const grid = refused.grid(api.projects.page, args)
	await expect(grid.awaitSync()).rejects.toThrow()
	await expect(refused.close()).rejects.toThrow('locked')
	expect(await base.pending('A')).toHaveLength(3)
	expect((await base.pending('A')).filter((key) => key?.startsWith('refusal:'))).toHaveLength(1)
	locked = false
	const reopened = createSync({ client: transport(reader, true).client, scope: 'A', persistence })
	const cold = reopened.grid(api.projects.page, args)
	void cold.preload().catch(() => {})
	await turn()
	await turn()
	expect(cold.getFrame()).toBeUndefined()
	expect(await base.entries('A')).toEqual([])
	expect((await base.pending('A')).filter((key) => key?.startsWith('refusal:'))).toHaveLength(1)
	await reopened.close()
})

test('a returning lease during cursor recovery keeps the replacement watch alive', async () => {
	const { reader } = await setup()
	const net = transport(reader, true)
	const sync = createSync({ client: net.client, scope: 'A', idleMs: 0 })
	vi.useFakeTimers()
	try {
		const source = sync.paginated(api.projects.page, args, { cursor: 'pre-rc5' })
		const release = source.utils.retain()
		void source.preload().catch(() => {})
		release()
		await net.deliver(true) // cursor refusal starts the head generation
		const returning = sync.paginated(api.projects.page, args, { cursor: 'pre-rc5' })
		const finish = returning.utils.retain()
		await vi.advanceTimersByTimeAsync(0)
		expect(returning).toBe(source)
		expect(net.active()).toBe(1)
		await net.deliver()
		await returning.utils.awaitSync()
		expect(returning.utils.getState()).toMatchObject({ status: 'live', restarted: true })
		finish()
		await vi.advanceTimersByTimeAsync(0)
		expect(net.active()).toBe(0)
		expect(sync.getStats().sources).toBe(0)
	} finally {
		await sync.close()
		vi.useRealTimers()
	}
})
