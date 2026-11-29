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

test('a source mounted while a declared write waits receives that proposal over its server base', async () => {
	const t = convexTest(schema, {
		'./projects.ts': () => import('./fixture-sync/functions'),
		'./writes.ts': () => import('./fixture-sync/writes'),
		'./_generated/server.ts': async () => ({}),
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
	// SAFETY: production reference-only transport overloads are a subset of convex-test.
	const query = reader.query as ConvexClient['query']
	// SAFETY: same reference-only mutation transport.
	const execute = reader.mutation as ConvexClient['mutation']
	const sync = createSync({
		client: {
			...net.client,
			query,
			mutation: async (ref, args) => {
				await gate
				return execute(ref, args)
			},
		},
		scope: 'A',
		manifest: unsafeTrustGeneratedSyncManifest({
			'writes:renameOwned': (await tableMutationMetadata(renameOwned))!,
		}),
	})
	const pending = sync.mutation(renameRef, { id, name: 'pending' })
	const list = sync.list(api.projects.list, { status: 'active' }),
		hold = list.utils.retain()
	await list.utils.awaitSync()
	expect(list.toArray.map((row) => row.name)).toEqual(['pending'])
	release()
	await pending
	hold()
	await sync.close()
})

test('automatic insert uses matching complete browse ranges, leaves server fields absent and keeps its renderer key', async () => {
	const { insertOwned } = await import('./fixture-sync/writes')
	const { browse } = await import('./fixture-sync/functions')
	const { browseQueryMetadata } = await import('../src/querying')
	const t = convexTest(schema, {
		'./projects.ts': () => import('./fixture-sync/functions'),
		'./writes.ts': () => import('./fixture-sync/writes'),
		'./_generated/server.ts': async () => ({}),
	})
	const reader = t.withIdentity({ subject: 'Alice' }),
		net = transport(reader)
	let release!: () => void
	const gate = new Promise<void>((yes) => {
		release = yes
	})
	// SAFETY: actual Convex query and mutation references use these production overloads.
	const query = reader.query as ConvexClient['query']
	// SAFETY: erase the additional convex-test direct-handler overload.
	const execute = reader.mutation as ConvexClient['mutation']
	const sync = createSync({
		client: {
			...net.client,
			query,
			mutation: async (ref, args) => {
				await gate
				return execute(ref, args)
			},
		},
		scope: 'A',
		manifest: unsafeTrustGeneratedSyncManifest({
			'projects:browse': (await browseQueryMetadata(browse))!,
			'writes:insertOwned': (await tableMutationMetadata(insertOwned))!,
		}),
	})
	const matching = sync.paginated(api.projects.browse, {
			tenant: 'A',
			filters: { status: { eq: 'active' } },
		}),
		other = sync.paginated(api.projects.browse, {
			tenant: 'A',
			filters: { status: { eq: 'archived' } },
		}),
		opaque = sync.list(api.projects.list, { status: 'active' })
	const releases = [matching.utils.retain(), other.utils.retain(), opaque.utils.retain()]
	await Promise.all([matching.utils.awaitSync(), other.utils.awaitSync(), opaque.utils.awaitSync()])
	const pending = sync.mutation(
		makeFunctionReference<
			'mutation',
			{ name: string; budget: number; status: 'active' | 'archived' },
			string
		>('writes:insertOwned'),
		{ name: 'new', budget: 3, status: 'active' },
	)
	const row = matching.toArray[0]?.page[0]
	expect(row).toMatchObject({ name: 'new', budget: 3, status: 'active', _sync: { pending: true } })
	expect(row).not.toHaveProperty('_creationTime')
	expect(other.toArray[0]?.page).toEqual([])
	expect(opaque.toArray).toEqual([])
	const key = matching.utils.getRowKey(row!)
	release()
	const id = await pending
	expect(matching.toArray[0]?.page[0]?._id).toBe(id)
	expect(matching.utils.getRowKey(matching.toArray[0]!.page[0]!)).toBe(key)
	releases.forEach((release) => release())
	await sync.close()
})

test('automatic patches re-evaluate browse membership before the explicit editor adds extra presentation', async () => {
	const { browse, browseContract } = await import('./fixture-sync/functions')
	const { browseQueryMetadata } = await import('../src/querying')
	const t = convexTest(schema, {
		'./projects.ts': () => import('./fixture-sync/functions'),
		'./writes.ts': () => import('./fixture-sync/writes'),
		'./_generated/server.ts': async () => ({}),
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
	// SAFETY: the reference-only client surface is a subset of these validated convex-test overloads.
	const query = reader.query as ConvexClient['query']
	// SAFETY: the reference-only client surface is a subset of these validated convex-test overloads.
	const execute = reader.mutation as ConvexClient['mutation']
	const sync = createSync({
		client: {
			...net.client,
			query,
			mutation: async (ref, args) => {
				await gate
				return execute(ref, args)
			},
		},
		scope: 'A',
		manifest: unsafeTrustGeneratedSyncManifest({
			'projects:browse': (await browseQueryMetadata(browse))!,
			'writes:renameOwned': (await tableMutationMetadata(renameOwned))!,
		}),
	})
	const match = sync.paginated(api.projects.browse, {
			tenant: 'A',
			filters: { name: { eq: 'before' } },
		}),
		list = sync.list(api.projects.list, { status: 'active' })
	const holds = [match.utils.retain(), list.utils.retain()]
	await Promise.all([match.utils.awaitSync(), list.utils.awaitSync()])
	const pending = sync.mutation(
		renameRef,
		{ id, name: 'after' },
		{
			optimistic: (edit) => {
				expect(list.toArray[0]?.name).toBe('after')
				edit.patch(list, id, { budget: 99 })
			},
		},
	)
	expect(match.toArray[0]?.page).toEqual([])
	expect(list.toArray[0]?.budget).toBe(99)
	release()
	await pending
	holds.forEach((fn) => fn())
	await sync.close()
	void browseContract
})
