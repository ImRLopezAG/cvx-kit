// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import type { ConvexClient } from 'convex/browser'
import { makeFunctionReference } from 'convex/server'
import { createSync } from '../src/sync'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { tableMutationMetadata } from '../src/querying'
import { api, schema } from './fixture-sync/functions'
import { renameOwned, removeOwned } from './fixture-sync/writes'
import { transport } from './fixture-sync/transport'

const renameRef = makeFunctionReference<'mutation', { id: string; name: string }, null>(
	'writes:renameOwned',
)
const removeRef = makeFunctionReference<'mutation', { id: string }, null>('writes:removeOwned')

test.each(['patch', 'remove'] as const)(
	'automatic %s reaches singleton, list and exact page before the server',
	async (operation) => {
		const t = convexTest(schema, {
			'./_generated/api.ts': async () => ({ api }),
			'./projects.ts': () => import('./fixture-sync/functions'),
			'./writes.ts': () => import('./fixture-sync/writes'),
		})
		const id = await t.run((ctx) =>
			ctx.db.insert('projects', { name: 'before', budget: 1, status: 'active' }),
		)
		const reader = t.withIdentity({ subject: 'Alice' }),
			net = transport(reader)
		let release!: () => void
		const gate = new Promise<void>((yes) => {
			release = yes
		})
		// SAFETY: convex-test's reference overload is the production client query surface.
		const query = reader.query as ConvexClient['query']
		// SAFETY: erase convex-test's additional handler overload.
		const execute = reader.mutation as ConvexClient['mutation']
		const client = {
			...net.client,
			query,
			mutation: (async (ref, args) => {
				await gate
				return execute(ref, args)
			}) satisfies ConvexClient['mutation'],
		}
		const manifest = unsafeTrustGeneratedSyncManifest({
			'writes:renameOwned': (await tableMutationMetadata(renameOwned))!,
			'writes:removeOwned': (await tableMutationMetadata(removeOwned))!,
		})
		const sync = createSync({ client, scope: 'A', manifest })
		const one = sync.one(api.projects.byId, { id }),
			list = sync.list(api.projects.list, { status: 'active' }),
			page = sync.paginated(api.projects.page, { status: 'active' })
		const holds = [one.utils.retain(), list.utils.retain(), page.utils.retain()]
		await Promise.all([one.utils.awaitSync(), list.utils.awaitSync(), page.utils.awaitSync()])
		const pending =
			operation === 'patch'
				? sync.mutation(renameRef, { id, name: 'after' })
				: sync.mutation(removeRef, { id })
		const rejected = pending.catch((error) => {
			throw error
		})
		expect(one.toArray.map((row) => row.name)).toEqual(operation === 'patch' ? ['after'] : [])
		expect(list.toArray.map((row) => row.name)).toEqual(operation === 'patch' ? ['after'] : [])
		expect(page.toArray[0]?.page.map((row) => row.name)).toEqual(
			operation === 'patch' ? ['after'] : [],
		)
		release()
		await rejected
		holds.forEach((hold) => hold())
		await sync.close()
	},
)
