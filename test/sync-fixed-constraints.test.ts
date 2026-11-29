/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-runtime-typeof -- Real-handler regression fixtures erase native overloaded client signatures only at their transport boundary. */
import { test, expect } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { makeFunctionReference } from 'convex/server'
import { v } from 'convex/values'
import { createSync } from '../src/sync'
import { browseQuery, browseQueryMetadata, tableMutationMetadata } from '../src/querying'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { registerQueryReader } from '../src/querying/security'
import { schema, relations, browseContract } from './fixture-sync/functions'
import { renameOwned } from './fixture-sync/writes'
import { transport } from './fixture-sync/transport'
test('patch membership respects fixed browse constraints', async () => {
	const browse = browseQuery({
		schema,
		relations,
		table: 'projects',
		index: 'by_budget',
		contract: browseContract,
		constraints: { name: { eq: 'before' } },
		args: { tenant: v.string() },
		cursor: { version: '1', currentKeyId: 'test', keys: { test: new Uint8Array(64).fill(7) } },
		context: async (ctx, { tenant }) => ({
			db: registerQueryReader(ctx.db, ctx.db, {
				scope: {
					mode: 'authenticated',
					principal: 'Alice',
					organization: null,
					tenant,
					role: null,
				},
				rules: {},
				defaultPolicy: 'allow',
			}),
		}),
	})
	const t = convexTest(schema, {
		'./owned.ts': async () => ({ browse }),
		'./writes.ts': () => import('./fixture-sync/writes'),
		'./_generated/server.ts': async () => ({}),
	})
	const id = await t.run((c) =>
		c.db.insert('projects', { name: 'before', budget: 1, status: 'active' }),
	)
	const a = t.withIdentity({ subject: 'Alice' })
	const net = transport(a)
	const sync = createSync({
		scope: 'A',
		client: {
			...net.client,
			query: a.query as any,
			mutation: a.mutation as any,
			connectionState: () => ({ isWebSocketConnected: false }),
		},
		manifest: unsafeTrustGeneratedSyncManifest({
			'owned:browse': (await browseQueryMetadata(browse))!,
			'writes:renameOwned': (await tableMutationMetadata(renameOwned))!,
		}),
	})
	const page = sync.paginated(makeFunctionReference<'query'>('owned:browse') as any, {
		tenant: 'A',
	})
	const hold = page.utils.retain()
	await page.utils.awaitSync()
	const p = sync
		.mutation(makeFunctionReference<'mutation'>('writes:renameOwned'), { id, name: 'after' })
		.catch((e) => e)
	await sync.flushWrites()
	const rows = page.toArray[0]?.page
	hold()
	await sync.close()
	await p
	expect(rows).toEqual([])
})
