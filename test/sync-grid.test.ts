import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { api, schema } from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
import { createSync, createMemoryPersistence } from '../src/sync'

async function setup(count = 18) {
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
		persistence: createMemoryPersistence(),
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
