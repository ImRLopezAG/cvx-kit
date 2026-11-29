// @vitest-environment node
import { writeFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'
import type { ConvexClient } from 'convex/browser'
import type { FunctionReturnType } from 'convex/server'
import { convexTest } from 'convex-test'
import { api, schema } from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
import { createSync, createMemoryPersistence, type SyncPersistence } from '../src/sync'

async function setup(count = 18, persistence: SyncPersistence = createMemoryPersistence()) {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
	})
	const ids = await db.run(async (ctx) => {
		const ids = []
		for (let budget = 1; budget <= count; budget++)
			ids.push(await ctx.db.insert('projects', { name: String(budget), budget, status: 'active' }))
		return ids
	})
	const net = transport(db.withIdentity({ subject: 'Alice' }))
	const sync = createSync({
		client: net.client,
		scope: 'grid',
		persistence,
	})
	return { db, ids, net, sync }
}
const args = { status: 'active' } as const

test('adjacent grid round trip keeps every id in order and releases deep watches at the top', async () => {
	const { sync, ids, net } = await setup()
	const view = sync.grid(api.projects.page, args, { pageSize: 3 })
	await view.awaitSync()
	const down = view.getFrame()!.page.map((row) => row._id)
	while (await view.nextPage()) down.push(...view.getFrame()!.page.map((row) => row._id))
	expect(down).toEqual(ids)
	const up = view.getFrame()!.page.map((row) => row._id)
	while (await view.previousPage()) up.unshift(...view.getFrame()!.page.map((row) => row._id))
	expect(up).toEqual(ids)
	expect(net.active()).toBe(1)
	await sync.close()
	expect(net.active()).toBe(0)
})

test('grid restores the exact first page and writes only exact and adaptive head identities', async () => {
	const snapshots = new Map<string, string>()
	const memory = createMemoryPersistence()
	const persistence: SyncPersistence = {
		...memory,
		async write(scope, key, value, policy) {
			snapshots.set(key, value)
			return memory.write(scope, key, value, policy)
		},
	}
	const { db, sync } = await setup(18, persistence)
	const exact = sync.paginated(api.projects.page, args, { pageSize: 3 })
	await exact.utils.awaitSync()
	await sync.close()
	const net = transport(db.withIdentity({ subject: 'Alice' }), true)
	const warm = createSync({ client: net.client, scope: 'grid', persistence })
	const view = warm.grid(api.projects.page, args, { pageSize: 3 })
	await view.preload()
	expect(view.getState().status).toBe('historical')
	expect(view.getFrame()!.page.map((row) => row.budget)).toEqual([1, 2, 3])
	await net.deliver()
	await view.awaitSync()
	while (await view.nextPage()) {}
	await view.awaitSync()
	expect(snapshots.size).toBe(2)
	await warm.close()
})

test('Back drains required split children in reverse across inserts and a deleted boundary', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	expect(view.getFrame()!.page.map((row) => row.budget)).toEqual([7, 8, 9])
	net.pause()
	const pending = view.previousPage()
	await expect.poll(() => net.active()).toBe(3)
	await expect.poll(() => net.active()).toBe(3)
	const inserted = await db.run(async (ctx) => {
		const result = []
		for (let n = 1; n <= 32; n++)
			result.push(
				await ctx.db.insert('projects', { name: `new ${n}`, budget: 3 + n / 40, status: 'active' }),
			)
		await ctx.db.delete('projects', ids[5]!)
		return result
	})
	await net.deliver()
	await pending
	const up = view.getFrame()!.page.map((row) => row._id)
	while (await view.previousPage()) up.unshift(...view.getFrame()!.page.map((row) => row._id))
	expect(up).toEqual([...ids.slice(0, 3), ...inserted, ...ids.slice(3, 5)])
	await view.nextPage()
	const forward = view.getFrame()!.page.map((row) => row.budget)
	expect(forward[0]).toBeGreaterThan(3)
	await sync.close()
})

test('stationary repair holds the complete frame during two bursts and retains the selected anchor', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	view.setAnchor(ids[7])
	for (let burst = 0; burst < 2; burst++) {
		const before = view.getFrame()
		await db.run(async (ctx) => {
			for (let n = 1; n <= 32; n++)
				await ctx.db.insert('projects', {
					name: `burst ${burst}/${n}`,
					budget: 7 + n / (40 + burst),
					status: 'active',
				})
		})
		await net.deliver(true)
		expect(view.getFrame()).toBe(before)
		await net.deliver()
		await view.awaitSync()
		expect(view.getFrame()!.page.some((row) => row._id === ids[7])).toBe(true)
		expect(view.getFrame()!.pageStatus).not.toBe('SplitRequired')
		await net.deliverLateUnbounded()
		expect(view.getFrame()!.page.some((row) => row._id === ids[7])).toBe(true)
	}
	expect(net.responses().required).toBeGreaterThan(0)
	await sync.close()
})

test('deleted anchor falls back to a surviving child', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	view.setAnchor(ids[7])
	await db.run(async (ctx) => {
		await ctx.db.delete('projects', ids[7]!)
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: `new ${n}`, budget: 7 + n / 40, status: 'active' })
	})
	await net.deliver()
	await view.awaitSync()
	expect(view.getFrame()!.page.length).toBeGreaterThan(0)
	expect(view.getFrame()!.page.some((row) => row._id === ids[7])).toBe(false)
	expect(view.getFrame()!.page[0]!.budget).toBe(7)
	expect(view.getFrame()!.pageStatus).not.toBe('SplitRequired')
	await sync.close()
})

test('Back retries when stationary repair moves its origin during acquisition', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	view.setAnchor(ids[7])
	net.pause()
	const back = view.previousPage()
	await expect.poll(() => net.active()).toBe(3)
	await db.run(async (ctx) => {
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: `new ${n}`, budget: 7 + n / 40, status: 'active' })
	})
	await net.deliver(true)
	await net.deliver()
	await back
	// A new child starts before anchor 8. Back must end there, rather than at the obsolete boundary 6.
	expect(view.getFrame()!.page.some((row) => row.budget > 6)).toBe(true)
	expect(view.getFrame()!.page.every((row) => row.budget < 8)).toBe(true)
	await sync.close()
})

test('refusal during a delayed repair clears the old parent and rejects readiness', async () => {
	const { db, sync, net } = await setup(12)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	await db.run(async (ctx) => {
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: String(n), budget: 7 + n / 40, status: 'active' })
	})
	await net.deliver(true)
	expect(view.getFrame()!.page.map((row) => row.budget)).toEqual([7, 8, 9])
	await db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	await net.deliver()
	await expect(view.awaitSync()).rejects.toThrow('Access refused')
	expect(view.getFrame()).toBeUndefined()
	expect(view.collection.toArray).toEqual([])
	await sync.close()
})

test('disposing during repair fences late callbacks while another consumer keeps its own range', async () => {
	const { db, sync, net } = await setup(12)
	const left = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	const right = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await left.awaitSync()
	await right.awaitSync()
	await left.nextPage()
	await left.nextPage()
	await db.run(async (ctx) => {
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: String(n), budget: 7 + n / 40, status: 'active' })
	})
	await net.deliver(true)
	await left.dispose()
	await net.deliverLate()
	expect(left.getFrame()).toBeUndefined()
	expect(left.collection.toArray).toEqual([])
	await net.deliver()
	await right.awaitSync()
	expect(right.getFrame()!.page.map((row) => row.budget)).toEqual([1, 2, 3])
	expect(net.active()).toBe(1)
	await sync.close()
	expect(net.active()).toBe(0)
})

test('middle-grid CursorError resets navigation identity and publishes only a recovered head', async () => {
	const { db, sync, net } = await setup(12)
	const view = sync.grid(api.projects.page, args, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	const oldIdentity = view.getFrame()!.navigationId
	await db.run((ctx) => ctx.db.insert('access', { allowed: true, generation: 2 }))
	await net.deliverOnly((args) => {
		const options = args.paginationOpts
		return options instanceof Object && 'cursor' in options && options.cursor !== null
	})
	await view.awaitSync()
	expect(view.getFrame()!.page.map((row) => row.budget)).toEqual([1, 2, 3])
	expect(view.getFrame()!.navigationId).toBeGreaterThan(oldIdentity)
	expect(view.getState().restarted).toBe(true)
	expect(await view.previousPage()).toBe(false)
	await view.nextPage()
	expect(view.getFrame()!.page.map((row) => row.budget)).toEqual([4, 5, 6])
	await sync.close()
})

test('relation grid treats the empty terminal continuation as exhausted and round trips', async () => {
	const { db, sync, ids } = await setup(1)
	const expected = await db.run(async (ctx) => {
		const result = []
		for (let ordinal = 1; ordinal <= 7; ordinal++)
			result.push(await ctx.db.insert('children', { projectId: ids[0]!, ordinal }))
		return result
	})
	const view = sync.grid(api.projects.childPage, { id: ids[0]! }, { pageSize: 3 })
	await view.awaitSync()
	const down = view.getFrame()!.page.map((row) => row._id)
	while (await view.nextPage()) down.push(...view.getFrame()!.page.map((row) => row._id))
	expect(down).toEqual(expected)
	expect(view.getFrame()!.continueCursor).toBe('')
	expect(view.getFrame()!.isDone).toBe(true)
	const up = view.getFrame()!.page.map((row) => row._id)
	while (await view.previousPage()) up.unshift(...view.getFrame()!.page.map((row) => row._id))
	expect(up).toEqual(expected)
	await sync.close()
})

test('native search fails clearly on its first response rather than publishing a grid', async () => {
	const { sync } = await setup(2)
	const view = sync.grid(api.projects.searchPage, { text: '1' })
	await expect(view.awaitSync()).rejects.toThrow('Grid requires a bounded-range browse endpoint')
	expect(view.getFrame()).toBeUndefined()
	await sync.close()
})

test('396-row (66-screen) traversal bounds watches and row slots and retains no deep range at the top', async () => {
	// 66 screens exercise recent eviction and sparse insertion, not sparse-tier eviction.
	const { sync, net, ids } = await setup(396)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 40 }, { pageSize: 6 })
	await view.awaitSync()
	const down = view.getFrame()!.page.map((row) => row._id)
	while (await view.nextPage()) down.push(...view.getFrame()!.page.map((row) => row._id))
	expect(down).toEqual(ids)
	const bottom = net.metrics()
	const up = view.getFrame()!.page.map((row) => row._id)
	while (await view.previousPage()) up.unshift(...view.getFrame()!.page.map((row) => row._id))
	expect(up).toEqual(ids)
	expect(net.metrics().peakWatches).toBeLessThanOrEqual(3)
	expect(net.metrics().peakRowSlots).toBeLessThanOrEqual(86)
	expect(net.metrics().watches).toBe(1)
	expect(net.metrics().rowSlots).toBe(6)
	const top = net.metrics()
	await sync.close()
	expect(net.metrics().watches).toBe(0)
	expect(net.metrics().rowSlots).toBe(0)
	if (process.env.CVX_SYNC_RESOURCE_REPORT)
		writeFileSync(
			process.env.CVX_SYNC_RESOURCE_REPORT,
			JSON.stringify({ rows: 396, pageSize: 6, bottom, top, closed: net.metrics() }, null, 2),
		)
})

test('canonical grid args share the head and watchQuery transport delivers private ranges', async () => {
	const { db, sync } = await setup(12)
	await sync.close()
	const net = transport(db.withIdentity({ subject: 'Alice' }))
	const session = createSync({ client: net.watchClient, scope: 'watchQuery-grid' })
	const one = session.grid(api.projects.page, { status: 'active', readLimit: 20 }, { pageSize: 3 })
	const two = session.grid(api.projects.page, { readLimit: 20, status: 'active' }, { pageSize: 3 })
	await one.awaitSync()
	await two.awaitSync()
	expect(net.active()).toBe(1)
	await one.nextPage()
	await two.nextPage()
	expect(net.active()).toBe(3)
	await one.dispose()
	expect(net.active()).toBe(2)
	expect(two.getFrame()!.page.map((row) => row.budget)).toEqual([4, 5, 6])
	await session.close()
	expect(net.active()).toBe(0)
})

test('stationary native SplitRecommended repairs to a complete anchored child', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.grid(api.projects.page, args, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	view.setAnchor(ids[7])
	await db.run(async (ctx) => {
		for (let n = 1; n <= 12; n++)
			await ctx.db.insert('projects', { name: String(n), budget: 7 + n / 20, status: 'active' })
	})
	const before = view.getFrame()
	await net.deliver(true)
	expect(net.responses().recommended).toBeGreaterThan(0)
	expect(view.getFrame()).toBe(before)
	await net.deliver()
	await view.awaitSync()
	expect(view.getFrame()!.page.some((row) => row._id === ids[7])).toBe(true)
	expect(view.getFrame()!.pageStatus).not.toBe('SplitRecommended')
	await sync.close()
})

test('a delayed grid restore cannot replace a refusal or recreate the retired frame', async () => {
	const memory = createMemoryPersistence()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const { db, sync } = await setup(3, memory)
	const first = sync.grid(api.projects.page, args, { pageSize: 3 })
	await first.awaitSync()
	await sync.close()
	const held: SyncPersistence = {
		...memory,
		async read(scope, key) {
			const bytes = await memory.read(scope, key)
			await gate
			return bytes
		},
	}
	await db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	const resumed = createSync({
		client: transport(db.withIdentity({ subject: 'Alice' })).client,
		scope: 'grid',
		persistence: held,
	})
	const refused = resumed.grid(api.projects.page, args, { pageSize: 3 })
	await expect(refused.awaitSync()).rejects.toThrow('Access refused')
	release()
	await new Promise(setImmediate)
	expect(refused.getFrame()).toBeUndefined()
	await resumed.close()
})

test('a delayed grid restore cannot overwrite a newer live frame', async () => {
	const memory = createMemoryPersistence()
	const { db, sync, ids } = await setup(3, memory)
	await sync.grid(api.projects.page, args, { pageSize: 3 }).awaitSync()
	await sync.close()
	let release!: () => void
	let entered!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const reading = new Promise<void>((resolve) => {
		entered = resolve
	})
	const held: SyncPersistence = {
		...memory,
		async read(scope, key) {
			const bytes = await memory.read(scope, key)
			entered()
			await gate
			return bytes
		},
	}
	const net = transport(db.withIdentity({ subject: 'Alice' }), true)
	const resumed = createSync({ client: net.client, scope: 'grid', persistence: held })
	const view = resumed.grid(api.projects.page, args, { pageSize: 3 })
	await reading
	await db.run((ctx) => ctx.db.patch('projects', ids[0]!, { name: 'newer' }))
	await net.deliver()
	await view.awaitSync()
	release()
	await new Promise(setImmediate)
	expect(view.getFrame()!.page[0]!.name).toBe('newer')
	expect(view.getState().status).toBe('live')
	await resumed.close()
})

test('a late corrupt grid read cannot invalidate a newer saved head', async () => {
	const memory = createMemoryPersistence()
	const { db, sync } = await setup(3, memory)
	await sync.close()
	let release!: () => void
	let entered!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const reading = new Promise<void>((resolve) => {
		entered = resolve
	})
	const keys: string[] = []
	const held: SyncPersistence = {
		...memory,
		async read() {
			entered()
			await gate
			return '42'
		},
		async write(scope, key, bytes, policy) {
			keys.push(key)
			return memory.write(scope, key, bytes, policy)
		},
	}
	const net = transport(db.withIdentity({ subject: 'Alice' }), true)
	const resumed = createSync({ client: net.client, scope: 'grid', persistence: held })
	const view = resumed.grid(api.projects.page, args, { pageSize: 3 })
	await reading
	await net.deliver()
	await view.awaitSync()
	release()
	await new Promise(setImmediate)
	await resumed.close()
	for (const key of keys) expect(await memory.read('grid', key)).toBeDefined()
})

test('Forward retries when stationary repair shortens its displayed upper boundary', async () => {
	const { db, sync, net } = await setup(12)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	net.pause()
	const forward = view.nextPage()
	await expect.poll(() => net.active()).toBe(3)
	await db.run(async (ctx) => {
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: String(n), budget: 7 + n / 40, status: 'active' })
	})
	await net.deliver(true)
	await net.deliver()
	await forward
	expect(view.getFrame()!.page[0]!.budget).toBeLessThan(8)
	expect(view.getFrame()!.page[0]!.budget).toBeGreaterThan(7)
	await sync.close()
})

test('shared grid head follows query start and saves shortened ranges separately from exact pages', async () => {
	const memory = createMemoryPersistence()
	const snapshots = new Map<string, string>()
	const persistence: SyncPersistence = {
		...memory,
		async write(scope, key, bytes, policy) {
			snapshots.set(JSON.parse(key)[2], bytes)
			return memory.write(scope, key, bytes, policy)
		},
	}
	const { db, sync, net } = await setup(12, persistence)
	const one = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	const two = sync.grid(api.projects.page, { readLimit: 20, ...args }, { pageSize: 3 })
	await one.awaitSync()
	await two.awaitSync()
	await db.run(async (ctx) => {
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: String(n), budget: n / 40, status: 'active' })
	})
	await net.deliver()
	await one.awaitSync()
	await two.awaitSync()
	expect(one.getFrame()!.startCursor).toBeNull()
	expect(one.getFrame()!.page[0]!.budget).toBe(1 / 40)
	expect(two.getFrame()!.page).toEqual(one.getFrame()!.page)
	expect(
		JSON.parse(snapshots.get('page')!).page.map((row: { budget: number }) => row.budget),
	).toEqual([1, 2, 3])
	expect(JSON.parse(snapshots.get('grid-head')!).page[0].budget).toBe(1 / 40)
	expect(net.active()).toBe(1)
	await sync.close()
})

test.each(['search', 'partial'] as const)(
	'grid never restores an incompatible %s exact snapshot as a complete frame',
	async (kind) => {
		const memory = createMemoryPersistence()
		const { db, sync } = await setup(30, memory)
		if (kind === 'search')
			await sync.paginated(api.projects.searchPage, { text: '1' }).utils.awaitSync()
		else {
			const page = sync.paginated(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 25 })
			await page.utils.awaitSync()
			expect(page.toArray[0]!.pageStatus).toBe('SplitRequired')
		}
		await sync.close()
		const net = transport(db.withIdentity({ subject: 'Alice' }), true)
		const resumed = createSync({ client: net.client, scope: 'grid', persistence: memory })
		const view =
			kind === 'search'
				? resumed.grid(api.projects.searchPage, { text: '1' })
				: resumed.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 25 })
		void view.preload().catch(() => {})
		await new Promise(setImmediate)
		expect(view.getFrame()).toBeUndefined()
		await resumed.close()
	},
)

test('flat grid families keep the first key policy across fresh closures', async () => {
	const { sync } = await setup(12)
	let firstKeys = 0
	let ignoredKeys = 0
	const first = sync.grid(api.projects.page, args, {
		pageSize: 3,
		getKey: (row) => {
			firstKeys++
			return row._id
		},
	})
	const second = sync.grid(
		api.projects.page,
		{ ...args },
		{
			pageSize: 3,
			getKey: (row) => {
				ignoredKeys++
				return `changed:${row._id}`
			},
		},
	)
	await first.awaitSync()
	await second.awaitSync()
	await second.nextPage()
	await second.previousPage()
	expect(firstKeys).toBeGreaterThan(0)
	expect(ignoredKeys).toBe(0)
	const versioned = sync.grid(api.projects.page, args, {
		pageSize: 3,
		version: 'changed-keys',
		getKey: (row) => {
			ignoredKeys++
			return `changed:${row._id}`
		},
	})
	await versioned.awaitSync()
	await versioned.nextPage()
	await versioned.previousPage()
	expect(ignoredKeys).toBeGreaterThan(0)
	await sync.close()
})

test('a terminal deep refusal retires the head and cannot recreate snapshots in this or a reopened session', async () => {
	const memory = createMemoryPersistence()
	const keys = new Set<string>()
	const persistence: SyncPersistence = {
		...memory,
		async write(scope, key, bytes, policy) {
			keys.add(key)
			return memory.write(scope, key, bytes, policy)
		},
	}
	const { db, sync, net } = await setup(12, persistence)
	const view = sync.grid(api.projects.page, args, { pageSize: 3 })
	await view.awaitSync()
	await view.nextPage()
	await db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	await net.deliverOnly((args) => {
		const options = args.paginationOpts
		return options instanceof Object && 'cursor' in options && options.cursor !== null
	})
	await expect(view.awaitSync()).rejects.toThrow('Access refused')
	for (const key of keys) expect(await memory.read('grid', key)).toBeUndefined()
	await db.run(async (ctx) => {
		const access = await ctx.db.query('access').first()
		await ctx.db.patch('access', access!._id, { allowed: true })
	})
	await net.deliver()
	await net.deliverLate()
	await new Promise(setImmediate)
	for (const key of keys) expect(await memory.read('grid', key)).toBeUndefined()
	expect(view.getState().status).toBe('error')
	expect(view.getFrame()).toBeUndefined()
	expect(net.active()).toBe(0)
	await sync.close()
	const reopened = createSync({
		client: transport(db.withIdentity({ subject: 'Alice' }), true).client,
		scope: 'grid',
		persistence,
	})
	const restored = reopened.grid(api.projects.page, args, { pageSize: 3 })
	void restored.preload().catch(() => {})
	await new Promise(setImmediate)
	expect(restored.getFrame()).toBeUndefined()
	await reopened.close()
})

test('obsolete unbounded head success cannot rewrite exact or adaptive snapshots', async () => {
	const memory = createMemoryPersistence()
	const saved = new Map<string, string>()
	const persistence: SyncPersistence = {
		...memory,
		async write(scope, key, bytes, policy) {
			saved.set(key, bytes)
			return memory.write(scope, key, bytes, policy)
		},
	}
	const { db, sync, net, ids } = await setup(12, persistence)
	const view = sync.grid(api.projects.page, args, { pageSize: 3 })
	await view.awaitSync()
	const before = new Map(saved)
	await db.run((ctx) => ctx.db.patch('projects', ids[0]!, { name: 'obsolete delivery' }))
	await net.deliverLateUnbounded()
	await new Promise(setImmediate)
	expect(saved).toEqual(before)
	expect(view.getFrame()!.page[0]!.name).toBe('1')
	for (const [key, bytes] of before) expect(await memory.read('grid', key)).toBe(bytes)
	await sync.close()
})

test('obsolete unbounded head error cannot fail a healthy family or delete its snapshots', async () => {
	const memory = createMemoryPersistence()
	const saved = new Map<string, string>()
	const persistence: SyncPersistence = {
		...memory,
		async write(scope, key, bytes, policy) {
			saved.set(key, bytes)
			return memory.write(scope, key, bytes, policy)
		},
	}
	const { db, sync, net } = await setup(12, persistence)
	const view = sync.grid(api.projects.page, args, { pageSize: 3 })
	await view.awaitSync()
	await db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	await net.deliverLateUnbounded()
	await new Promise(setImmediate)
	expect(view.getState().status).toBe('live')
	expect(view.getFrame()!.page.map((row) => row.budget)).toEqual([1, 2, 3])
	for (const [key, bytes] of saved) expect(await memory.read('grid', key)).toBe(bytes)
	await sync.close()
})

test('head repair through an emptied left child preserves query start live and after reopening', async () => {
	const memory = createMemoryPersistence()
	const { db, sync, net } = await setup(12, memory)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await view.awaitSync()
	await db.run(async (ctx) => {
		for (let n = 1; n <= 32; n++)
			await ctx.db.insert('projects', { name: String(n), budget: n / 40, status: 'active' })
	})
	await net.deliver(true)
	const before = view.getFrame()
	await db.run(async (ctx) => {
		for (const row of await ctx.db.query('projects').collect())
			if (row.budget < 1) await ctx.db.delete('projects', row._id)
	})
	expect(view.getFrame()).toBe(before)
	await net.deliver()
	await view.awaitSync()
	expect(view.getFrame()!.startCursor).toBeNull()
	expect(view.getFrame()!.page).toEqual([])
	await sync.close()
	const delayed = transport(db.withIdentity({ subject: 'Alice' }), true)
	const reopened = createSync({ client: delayed.client, scope: 'grid', persistence: memory })
	const restored = reopened.grid(api.projects.page, { ...args, readLimit: 20 }, { pageSize: 3 })
	await restored.preload()
	expect(restored.getState().status).toBe('historical')
	expect(restored.getFrame()!.startCursor).toBeNull()
	expect(restored.getFrame()!.page).toEqual([])
	await delayed.deliver()
	await restored.awaitSync()
	await db.run((ctx) =>
		ctx.db.insert('projects', { name: 'new first', budget: -1, status: 'active' }),
	)
	await delayed.deliver()
	await restored.awaitSync()
	expect(restored.getFrame()!.page[0]!.budget).toBe(-1)
	expect(restored.getFrame()!.startCursor).toBeNull()
	await reopened.close()
})

test('a large anchor repair resumes beyond 256 productive splits without dropping the old frame', async () => {
	// Budget 6 splits each inserted row; 258 rows cross the former 256-split cap.
	const { db, sync, net, ids } = await setup(4)
	const view = sync.grid(api.projects.page, { ...args, readLimit: 6 }, { pageSize: 1 })
	await view.awaitSync()
	await view.nextPage()
	await view.nextPage()
	view.setAnchor(ids[2])
	const before = view.getFrame()
	await db.run(async (ctx) => {
		for (let n = 1; n <= 258; n++)
			await ctx.db.insert('projects', { name: String(n), budget: 2 + n / 600, status: 'active' })
	})
	await net.deliver(true)
	expect(view.getFrame()).toBe(before)
	const nextTurn = new Promise((resolve) => setTimeout(() => resolve(view.getFrame()), 0))
	await net.deliver()
	await view.awaitSync()
	expect(await nextTurn).toBe(before)
	expect(net.responses().required).toBeGreaterThan(256)
	expect(view.getState().status).toBe('live')
	expect(view.getFrame()!.page.some((row) => row._id === ids[2])).toBe(true)
	expect(view.getFrame()!.pageStatus).not.toBe('SplitRequired')
	await sync.close()
	expect(net.active()).toBe(0)
})

test('disposing before the first response cancels readiness and navigation without stopping another head consumer', async () => {
	const { sync, net } = await setup(12)
	net.pause()
	const left = sync.grid(api.projects.page, args, { pageSize: 3 })
	const right = sync.grid(api.projects.page, args, { pageSize: 3 })
	let ready = 'pending'
	let navigation = 'pending'
	const readyResult = left.awaitSync().then(
		() => {
			ready = 'resolved'
		},
		() => {
			ready = 'rejected'
		},
	)
	const navigationResult = left.nextPage().then(
		() => {
			navigation = 'resolved'
		},
		() => {
			navigation = 'rejected'
		},
	)
	await new Promise(setImmediate)
	await left.dispose()
	await new Promise(setImmediate)
	expect(ready).toBe('rejected')
	expect(navigation).toBe('rejected')
	expect(left.getState().status).toBe('closed')
	await net.deliver()
	await right.awaitSync()
	await Promise.all([readyResult, navigationResult])
	await expect(left.awaitSync()).rejects.toThrow('Grid has been disposed')
	const disposedCollectionStatus = left.collection.status
	await expect(left.preload()).rejects.toThrow('Grid has been disposed')
	expect(left.collection.status).toBe(disposedCollectionStatus)
	await expect(left.nextPage()).rejects.toThrow('Grid has been disposed')
	await expect(left.previousPage()).rejects.toThrow('Grid has been disposed')
	expect(left.getFrame()).toBeUndefined()
	expect(right.getFrame()!.page.map((row) => row.budget)).toEqual([1, 2, 3])
	await sync.close()
})

test('an empty complete root child terminates head repair without starving timers and remains navigable', async () => {
	let calls = 0
	let active = 0
	let timerRan = false
	let callsAtTimer = 0
	const timer = new Promise<void>((resolve) =>
		setTimeout(() => {
			timerRan = true
			callsAtTimer = calls
			resolve()
		}, 0),
	)
	const client: Pick<ConvexClient, 'onUpdate'> = {
		onUpdate(ref, queryArgs, receive) {
			const n = ++calls
			active++
			// SAFETY: this controlled transport is used only with the page fixture reference below.
			const range = queryArgs.paginationOpts as { cursor: string | null; endCursor?: string }
			queueMicrotask(() => {
				if (n > 300) return
				const result =
					range.cursor === null && range.endCursor === 'cut'
						? { page: [], continueCursor: 'cut', isDone: false }
						: range.cursor === null
							? {
									page: [],
									continueCursor: 'end',
									isDone: false,
									pageStatus: 'SplitRequired',
									splitCursor: 'cut',
								}
							: { page: [{ _id: 'right', budget: 1 }], continueCursor: '', isDone: true }
				// SAFETY: intentional wire responses exercise head boundary handling through the public client.
				receive(result as FunctionReturnType<typeof ref>)
			})
			const release = () => {
				active--
			}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	const sync = createSync({ client, scope: 'empty-root' })
	const view = sync.grid(api.projects.page, args)
	let ready = false
	void view.awaitSync().then(
		() => {
			ready = true
		},
		() => {},
	)
	try {
		await timer
		expect(timerRan).toBe(true)
		expect(callsAtTimer).toBeLessThan(64)
		expect(ready).toBe(true)
		expect(view.getFrame()!.startCursor).toBeNull()
		expect(view.getFrame()!.page).toEqual([])
		expect(view.getFrame()!.continueCursor).toBe('cut')
		expect(await view.nextPage()).toBe(true)
		expect(view.getFrame()!.page.map((row) => row._id)).toEqual(['right'])
	} finally {
		await sync.close()
	}
	expect(active).toBe(0)
})

test('first-response refusal rejects pending and later preload and navigation; disposal takes precedence', async () => {
	const { db, net, sync } = await setup(2)
	net.pause()
	const view = sync.grid(api.projects.page, args)
	let settled = false
	const pending = view.preload().then(
		() => 'resolved',
		(error) => {
			settled = true
			return error.message
		},
	)
	await new Promise(setImmediate)
	await db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	await net.deliver()
	await new Promise(setImmediate)
	try {
		expect(view.getState().status).toBe('error')
		expect(settled).toBe(true)
		expect(await pending).toContain('Access refused')
		for (const operation of [
			() => view.preload(),
			() => view.awaitSync(),
			() => view.nextPage(),
			() => view.previousPage(),
		])
			await expect(operation()).rejects.toThrow('Access refused')
	} finally {
		await view.dispose()
		await sync.close()
	}
	for (const operation of [
		() => view.preload(),
		() => view.awaitSync(),
		() => view.nextPage(),
		() => view.previousPage(),
	])
		await expect(operation()).rejects.toThrow('Grid has been disposed')
})

test('endless split responses yield work then fail the family at the documented repair limit', async () => {
	let calls = 0
	let active = 0
	let callsAtTimer = 0
	const timer = new Promise<void>((resolve) =>
		setTimeout(() => {
			callsAtTimer = calls
			resolve()
		}, 0),
	)
	const client: Pick<ConvexClient, 'onUpdate'> = {
		onUpdate(ref, _args, receive) {
			const n = ++calls
			active++
			queueMicrotask(() => {
				// SAFETY: malformed endpoint responses test the explicit supported repair limit, with opaque tokens.
				receive({
					page: [],
					continueCursor: 'end',
					isDone: false,
					pageStatus: 'SplitRequired',
					splitCursor: String(n),
				} as FunctionReturnType<typeof ref>)
			})
			const release = () => {
				active--
			}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	const sync = createSync({ client, scope: 'endless-splits' })
	const view = sync.grid(api.projects.page, args)
	try {
		await expect(view.awaitSync()).rejects.toThrow('supported limit of 4096 split responses')
		await timer
		expect(callsAtTimer).toBeLessThanOrEqual(64)
		expect(calls).toBe(4097)
		expect(active).toBe(0)
		expect(view.getState().status).toBe('error')
		await expect(view.preload()).rejects.toThrow('supported limit')
	} finally {
		await sync.close()
	}
})
