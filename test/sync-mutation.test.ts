// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { createSync } from '../src/sync'
import { api, schema } from './fixture-sync/functions'
import { writeApi } from './fixture-sync/writes'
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
	hold()
	await sync.close()
})
