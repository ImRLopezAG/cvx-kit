import { expect, test } from 'vite-plus/test'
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
	const view = sync.paginated(api.projects.page, { pageSize: 3 }).grid()(args)
	await view.awaitSync()
	const down = [...view.getFrame()!.page.map((row) => row._id)]
	while (await view.nextPage()) down.push(...view.getFrame()!.page.map((row) => row._id))
	expect(down).toEqual(ids)
	const up = [...view.getFrame()!.page.map((row) => row._id)]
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
		async write(scope, key, value) {
			snapshots.set(key, value)
			await memory.write(scope, key, value)
		},
	}
	const { db, sync } = await setup(18, persistence)
	const exact = sync.paginated(api.projects.page, { pageSize: 3 }).page(args)
	await exact.utils.awaitSync()
	await sync.close()
	const net = transport(db.withIdentity({ subject: 'Alice' }), true)
	const warm = createSync({ client: net.client, scope: 'grid', persistence })
	const view = warm.paginated(api.projects.page, { pageSize: 3 }).grid()(args)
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
	const view = sync.paginated(api.projects.page, { pageSize: 3 }).grid()({ ...args, readLimit: 20 })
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
	const view = sync.paginated(api.projects.page, { pageSize: 3 }).grid()({ ...args, readLimit: 20 })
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
	}
	await sync.close()
})

test('deleted anchor falls back to a surviving child', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.paginated(api.projects.page, { pageSize: 3 }).grid()({ ...args, readLimit: 20 })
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
	expect(view.getFrame()!.pageStatus).not.toBe('SplitRequired')
	await sync.close()
})

test('Back retries when stationary repair moves its origin during acquisition', async () => {
	const { db, sync, net, ids } = await setup(12)
	const view = sync.paginated(api.projects.page, { pageSize: 3 }).grid()({ ...args, readLimit: 20 })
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
