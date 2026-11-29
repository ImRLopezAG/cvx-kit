import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { createSync, createMemoryPersistence } from '../src/sync'
import { browseQueryMetadata } from '../src/querying'
import * as functions from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
const { schema, api, browse } = functions
async function setup(pageSize = 25, filters = {}) {
	const db = convexTest(schema, {
		'./projects.ts': async () => functions,
		'./_generated/server.ts': async () => ({}),
	})
	await db.run(async (ctx) => {
		for (const budget of [1, 2, 3])
			await ctx.db.insert('projects', {
				name: `item${budget}`,
				budget,
				status: budget === 2 ? 'archived' : 'active',
			})
	})
	const t = transport(db.withIdentity({ subject: 'viewer' }))
	const persistence = createMemoryPersistence()
	const manifest = unsafeTrustGeneratedSyncManifest({
		'projects:browse': (await browseQueryMetadata(browse))!,
	})
	const sync = createSync({ client: t.client, scope: 'viewer', persistence, manifest })
	const page = sync.paginated(api.projects.browse, { tenant: 't', filters }, { pageSize })
	await page.utils.awaitSync()
	await sync.close()
	t.pause()
	return { t, persistence, manifest, pageSize, db }
}
test('first-page preview is complete from an exhausted broader snapshot, carries no cursor, and exact replaces it', async () => {
	const base = await setup()
	const sync = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence: base.persistence,
		manifest: base.manifest,
	})
	const page = sync.paginated(api.projects.browse, { tenant: 't', filters: { status: 'active' } })
	const seen: (number | undefined)[][] = []
	const observer = page.subscribeChanges((changes) => {
		for (const change of changes)
			if (change.type !== 'delete') seen.push(change.value.page.map((row) => row.budget))
	})
	await page.preload()
	expect(seen).toContainEqual([1, 3])
	expect(page.toArray[0]).toMatchObject({
		derived: true,
		coverage: 'complete',
		continueCursor: null,
		page: [{ budget: 1 }, { budget: 3 }],
	})
	expect(page.toArray[0]).not.toHaveProperty('isDone')
	expect(page.utils.getState().coverage).toBe('complete')
	let authoritative = false
	const live = page.utils.awaitSync().then(() => {
		authoritative = true
	})
	await sync.retryInvalidations() // Drain accepted writes before checking disk contents.
	expect(authoritative).toBe(false)
	expect(await base.persistence.entries('viewer')).toHaveLength(1)
	expect(sync.paginated(api.projects.browse, { tenant: 't', filters: { status: 'active' } })).toBe(
		page,
	)
	expect(page.utils.getState().status).toBe('historical')
	await base.db.run(async (ctx) => {
		for (const row of await ctx.db.query('projects').collect())
			if (row.budget === 3) await ctx.db.delete(row._id)
	})
	await base.t.deliver()
	await live
	expect(page.utils.getState().coverage).toBeUndefined()
	expect(page.toArray[0]?.page.map((row) => row.budget)).toEqual([1])
	expect(page.toArray[0]?.derived).toBe(false)
	expect(page.toArray).toHaveLength(1)
	expect(seen).toContainEqual([1])
	observer.unsubscribe()
	await sync.close()
})
test('truncated broader snapshot and Mine-to-All broadening produce partial previews', async () => {
	for (const [size, filters, target] of [
		[1, {}, { status: 'active' }],
		[25, { status: 'active' }, {}],
	] as const) {
		const base = await setup(size, filters)
		const sync = createSync({
			client: base.t.client,
			scope: 'viewer',
			persistence: base.persistence,
			manifest: base.manifest,
		})
		const page = sync.paginated(
			api.projects.browse,
			{ tenant: 't', filters: target },
			{ pageSize: size },
		)
		await page.preload()
		expect(page.utils.getState().coverage).toBe('partial')
		expect(page.toArray[0]).toMatchObject({
			derived: true,
			coverage: 'partial',
			continueCursor: null,
		})
		expect(page.toArray[0]).not.toHaveProperty('isDone')
		await sync.close()
	}
})
test('different scope, residual args, fingerprint, unsupported filters and grids do not derive', async () => {
	const base = await setup()
	for (const options of [
		{ scope: 'other' },
		{ args: { tenant: 'other' } },
		{
			manifest: unsafeTrustGeneratedSyncManifest({
				'projects:browse': { ...base.manifest['projects:browse'], fingerprint: 'changed' },
			}),
		},
	]) {
		const sync = createSync({
			client: base.t.client,
			scope: 'viewer',
			persistence: base.persistence,
			manifest: base.manifest,
			...options,
		})
		const page = sync.paginated(api.projects.browse, {
			filters: { status: 'active' },
			tenant: options.args?.tenant ?? 't',
		})
		void page.preload().catch(() => {})
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(page.utils.getState().coverage).toBeUndefined()
		expect(page.toArray).toEqual([])
		await sync.close()
	}
	const sync = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence: base.persistence,
		manifest: base.manifest,
	})
	const grid = sync.grid(api.projects.browse, { tenant: 't', filters: { status: 'active' } })
	await new Promise((resolve) => setTimeout(resolve, 5))
	expect(grid.getState().status).toBe('loading')
	await sync.close()
})
test('exact refusal suppresses an already derived preview and late discovery', async () => {
	const base = await setup()
	const sync = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence: base.persistence,
		manifest: base.manifest,
	})
	const page = sync.paginated(api.projects.browse, { tenant: 't', filters: { status: 'active' } })
	await page.preload()
	expect(page.utils.getState().coverage).toBe('complete')
	await base.db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	await base.t.deliver()
	await expect(page.utils.awaitSync()).rejects.toThrow('Access refused')
	expect(page.utils.getState().coverage).toBeUndefined()
	expect(page.utils.getState().status).toBe('error')
	expect(page.toArray).toEqual([])
	await sync.close()
})

test('a refused exact query fences a candidate read that completes late', async () => {
	const base = await setup()
	const candidates = await base.persistence.entries('viewer')
	let start!: () => void, release!: () => void
	const started = new Promise<void>((r) => (start = r))
	const held = new Promise<void>((r) => (release = r))
	const persistence = {
		...base.persistence,
		async read(...args: Parameters<typeof base.persistence.read>) {
			const bytes = await base.persistence.read(...args)
			if (args[1] === candidates[0]!.key) {
				start()
				await held
			}
			return bytes
		},
	}
	const sync = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence,
		manifest: base.manifest,
	})
	const page = sync.paginated(api.projects.browse, { tenant: 't', filters: { status: 'active' } })
	void page.preload().catch(() => {})
	await started
	await base.db.run((ctx) => ctx.db.insert('access', { allowed: false }))
	await base.t.deliver()
	await expect(page.utils.awaitSync()).rejects.toThrow('Access refused')
	release()
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(page.utils.getState().coverage).toBeUndefined()
	expect(page.utils.getState().status).toBe('error')
	expect(page.toArray).toEqual([])
	await sync.close()
})

test('candidate discovery inspects at most 32 newest entries and unowned manifests stay exact-only', async () => {
	const base = await setup()
	const time = Date.now() + 1
	for (let i = 0; i < 32; i++)
		await base.persistence.write('viewer', `unrelated-${i}`, '[]', {
			now: time + i,
			maxEntries: 100,
			maxBytes: 1000000,
			maxEntryBytes: 1000000,
			ttlMs: 1000000,
		})
	const sync = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence: base.persistence,
		manifest: base.manifest,
	})
	const page = sync.paginated(api.projects.browse, { tenant: 't', filters: { status: 'active' } })
	void page.preload().catch(() => {})
	await new Promise((resolve) => setTimeout(resolve, 5))
	expect(page.utils.getState().coverage).toBeUndefined()
	expect(page.utils.getState().status).toBe('loading')
	await sync.close()
	const exactOnly = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence: base.persistence,
		manifest: { 'projects:browse': { fingerprint: base.manifest['projects:browse'].fingerprint } },
	})
	const other = exactOnly.paginated(api.projects.browse, {
		tenant: 't',
		filters: { status: 'active' },
	})
	void other.preload().catch(() => {})
	await new Promise((resolve) => setTimeout(resolve, 5))
	expect(other.utils.getState().coverage).toBeUndefined()
	await exactOnly.close()
})

test('explicitly trusted list metadata derives typed rows through the same preview path', async () => {
	const base = await setup()
	const manifest = unsafeTrustGeneratedSyncManifest({
		'projects:browseList': base.manifest['projects:browse'],
	})
	const scope = 'trusted-list-fixture'
	const live = transport(base.db.withIdentity({ subject: 'viewer' }))
	const first = createSync({ client: live.client, scope, persistence: base.persistence, manifest })
	const rows = first.list(api.projects.browseList, { tenant: 't' })
	await rows.utils.awaitSync()
	await first.close()
	const sync = createSync({ client: base.t.client, scope, persistence: base.persistence, manifest })
	const narrowed = sync.list(api.projects.browseList, {
		tenant: 't',
		filters: { status: 'active' },
	})
	await narrowed.preload()
	expect(narrowed.toArray.map((row) => row.budget)).toEqual([1, 3])
	expect(narrowed.utils.getState().coverage).toBe('complete')
	await sync.close()
})

for (const kind of ['page', 'grid'] as const)
	for (const mounted of [false, true])
		test(`peer ${kind} refusal fences ${mounted ? 'mounted' : 'unmounted'} identity reacquisition until an authoritative answer`, async () => {
			const base = await setup()
			const { createMemoryInvalidationChannel } = await import('../src/sync')
			const channel = createMemoryInvalidationChannel()
			const net = transport(base.db.withIdentity({ subject: 'viewer' }), true)
			const config = {
				scope: 'viewer',
				persistence: base.persistence,
				manifest: base.manifest,
				channel,
			}
			const a = createSync({ ...config, client: net.client })
			const b = createSync({ ...config, client: base.t.client })
			const args = { tenant: 't', filters: { status: 'active' as const } }
			if (mounted) await b.paginated(api.projects.browse, args).preload()
			const refused =
				kind === 'page' ? a.paginated(api.projects.browse, args) : a.grid(api.projects.browse, args)
			await base.db.run((ctx) => ctx.db.insert('access', { allowed: false }))
			await net.deliver()
			await expect(
				'utils' in refused ? refused.utils.awaitSync() : refused.awaitSync(),
			).rejects.toThrow('Access refused')
			await b.retryInvalidations()
			const again = b.paginated(api.projects.browse, args)
			void again.preload().catch(() => {})
			await new Promise((resolve) => setTimeout(resolve, 5))
			expect(again.utils.getState().coverage).toBeUndefined()
			expect(again.toArray).toEqual([])
			await base.db.run(async (ctx) => {
				for (const row of await ctx.db.query('access').collect()) await ctx.db.delete(row._id)
			})
			await base.t.deliver()
			await again.utils.awaitSync()
			expect(again.utils.getState().status).toBe('live')
			await again.cleanup()
			base.t.pause()
			const exact = (await base.persistence.entries('viewer')).find((entry) =>
				entry.key.includes('active'),
			)!
			await base.persistence.remove('viewer', exact.key)
			await again.preload()
			expect(again.utils.getState().coverage).toBe('complete')
			await a.close()
			await b.close()
		})

test('an unregistered handwritten runtime manifest is exact-only even with coverage eligibility', async () => {
	const base = await setup()
	const sync = createSync({
		client: base.t.client,
		scope: 'viewer',
		persistence: base.persistence,
		// SAFETY: deliberately bypass static eligibility to exercise JavaScript configuration at runtime.
		manifest: { ...base.manifest } as any,
	})
	const page = sync.paginated(api.projects.browse, { tenant: 't', filters: { status: 'active' } })
	void page.preload().catch(() => {})
	await new Promise((resolve) => setTimeout(resolve, 5))
	expect(page.utils.getState().coverage).toBeUndefined()
	expect(page.toArray).toEqual([])
	expect(page.utils.getState().status).toBe('loading')
	await sync.close()
})

for (const peer of [false, true])
	test(`${peer ? 'peer' : 'local'} exact-page refusal also fences a surviving grid-head snapshot`, async () => {
		const base = await setup()
		const args = { tenant: 't', filters: { status: 'active' as const } }
		const net = transport(base.db.withIdentity({ subject: 'viewer' }))
		const config = { scope: 'viewer', persistence: base.persistence, manifest: base.manifest }
		const seed = createSync({ ...config, client: net.client })
		await seed.grid(api.projects.browse, args).awaitSync()
		await seed.close()
		net.pause()
		const { createMemoryInvalidationChannel } = await import('../src/sync')
		const channel = createMemoryInvalidationChannel()
		const a = createSync({ ...config, client: net.client, channel })
		const b = peer ? createSync({ ...config, client: base.t.client, channel }) : a
		const page = a.paginated(api.projects.browse, args)
		await page.preload()
		await base.db.run((ctx) => ctx.db.insert('access', { allowed: false }))
		await net.deliver()
		await expect(page.utils.awaitSync()).rejects.toThrow('Access refused')
		await b.retryInvalidations()
		net.pause()
		const view = b.grid(api.projects.browse, args)
		void view.preload().catch(() => {})
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(view.getFrame()).toBeUndefined()
		expect(view.getState().status).toBe('loading')
		await a.close()
		if (b !== a) await b.close()
	})
