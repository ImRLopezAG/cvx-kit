// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { cursorPages } from '../src/sync/pages'
import { kitCollection } from '../src/sync'
import { testStorage } from './fixture-sync/stores'
import { restoreTransport, type RestoreRow } from './fixture-sync/restore'
const query = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: RestoreRow[]; continueCursor: string; isDone: boolean }
>('restore:pages')
// Page snapshots are one JSON value per key on every adapter; each restore case takes one adapter.
for (const kind of ['indexeddb'] as const)
	test(`${kind}: restore admits at most 16 unconfirmed intervals and stays historical`, async () => {
		const storage = await testStorage(kind)
		const options = { id: 'capped', scope: 'viewer', query, pageSize: 2 }
		const seed = kitCollection({
			...options,
			adapter: storage.store,
			client: restoreTransport(42).client,
		})
		await seed.preload()
		await seed.utils.awaitSync()
		for (let i = 0; i < 19; i++) await seed.loadMore()
		await seed.utils.close()
		await storage.reopen()
		const net = restoreTransport(42, 0, true)
		const c = kitCollection({ ...options, adapter: storage.store, client: net.client })
		const cDependent = createLiveQueryCollection((q) => q.from({ row: c }))
		const cSubscription = cDependent.subscribeChanges(() => {})
		try {
			await c.preload()
			await cDependent.preload()
			expect(c.toArray).toHaveLength(40)
			expect(cDependent.toArray).toHaveLength(40)
			expect(net.watches()).toHaveLength(16)
			const answered = new Set<ReturnType<typeof net.watches>[number]>()
			for (let i = 0; i < 20; i++) {
				const watch = net.watches().find((watch) => !answered.has(watch))!
				answered.add(watch)
				net.answer(watch)
				expect(net.watches().length - answered.size).toBe(Math.min(16, 19 - i))
				if (i < 19) expect(c.utils.getState().status).toBe('historical')
			}
			await c.utils.awaitSync()
			expect(c.utils.getState().status).toBe('live')
			expect(net.watches()).toHaveLength(20)
		} finally {
			cSubscription.unsubscribe()
			await cDependent.cleanup()
			await c.utils.close()
			expect(net.watches()).toHaveLength(0)
			await storage.cleanup()
		}
	})
for (const kind of ['node'] as const)
	test(`${kind}: saved intervals subscribe together and publish one complete live range`, async () => {
		const storage = await testStorage(kind)
		const options = { id: 'saved', scope: 'viewer', query, pageSize: 2 }
		const seedNet = restoreTransport(12)
		const seed = kitCollection({ ...options, adapter: storage.store, client: seedNet.client })
		await seed.preload()
		await seed.utils.awaitSync()
		for (let i = 0; i < 4; i++) await seed.loadMore()
		await seed.utils.close()
		await storage.reopen()
		const net = restoreTransport(12, 0, true)
		const c = kitCollection({ ...options, adapter: storage.store, client: net.client })
		const live: number[] = []
		const stop = c.utils.subscribeState(() => {
			if (c.utils.getState().status === 'live') live.push(c.toArray.length)
		})
		const cDependent = createLiveQueryCollection((q) => q.from({ row: c }))
		const cSubscription = cDependent.subscribeChanges(() => {})
		try {
			await c.preload()
			await cDependent.preload()
			expect(c.toArray).toHaveLength(10)
			expect(cDependent.toArray).toHaveLength(10)
			expect(c.utils.getState().status).toBe('historical')
			expect(net.watches()).toHaveLength(5)
			const subscriptions = net.watches()
			expect(subscriptions.map((watch) => watch.args.paginationOpts)).toMatchObject([
				{ cursor: null, endCursor: '1' },
				{ cursor: '1', endCursor: '3' },
				{ cursor: '3', endCursor: '5' },
				{ cursor: '5', endCursor: '7' },
				{ cursor: '7' },
			])
			net.rows.push({ _id: 'middle', value: 4.5 })
			for (const watch of subscriptions.slice(1).reverse()) {
				net.answer(watch)
				expect(c.utils.getState().status).toBe('historical')
				expect(c.toArray).toHaveLength(10)
				expect(cDependent.toArray).toHaveLength(10)
			}
			net.answer(subscriptions[0])
			await c.utils.awaitSync()
			expect(c.toArray).toHaveLength(11)
			expect(cDependent.toArray).toHaveLength(11)
			expect(new Set(c.toArray.map((row) => row._id)).size).toBe(11)
			expect(new Set(cDependent.toArray.map((row) => row._id)).size).toBe(11)
			expect(c.toArray.map((row) => row._id)).toContain('9')
			expect(cDependent.toArray.map((row) => row._id)).toContain('9')
			expect(live).toEqual([11])
		} finally {
			stop()
			cSubscription.unsubscribe()
			await cDependent.cleanup()
			await c.utils.close()
			await storage.cleanup()
		}
	})
for (const kind of ['expo'] as const)
	test(`${kind}: a late saved range restores depth without replacing fresh rows`, async () => {
		const storage = await testStorage(kind)
		const options = { id: 'late-saved', scope: 'viewer', query, pageSize: 2 }
		const seed = kitCollection({
			...options,
			adapter: storage.store,
			client: restoreTransport(12).client,
		})
		await seed.preload()
		await seed.utils.awaitSync()
		for (let i = 0; i < 4; i++) await seed.loadMore()
		await seed.utils.close()
		await storage.reopen()
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const adapter = {
			...storage.store,
			async read(...args: Parameters<typeof storage.store.read>) {
				const value = await storage.store.read(...args)
				await gate
				return value
			},
		}
		const net = restoreTransport(12)
		for (const row of net.rows) row._id = 'fresh:' + row._id
		const c = kitCollection({ ...options, adapter, client: net.client })
		const cDependent = createLiveQueryCollection((q) => q.from({ row: c }))
		const cSubscription = cDependent.subscribeChanges(() => {})
		try {
			void c.preload()
			await expect.poll(() => c.toArray.length).toBe(2)
			await expect.poll(() => cDependent.toArray.length).toBe(2)
			const staleFrames: string[][] = []
			const stop = c.subscribeChanges(() => {
				const keys = c.toArray.map((row) => row._id)
				if (keys.some((key) => !key.startsWith('fresh:'))) staleFrames.push(keys)
			})
			release()
			await c.utils.retryPersistence()
			await c.utils.awaitSync()
			await expect.poll(() => c.toArray.length).toBe(10)
			await expect.poll(() => cDependent.toArray.length).toBe(10)
			expect(net.watches()).toHaveLength(5)
			expect(staleFrames).toEqual([])
			stop.unsubscribe()
		} finally {
			release()
			cSubscription.unsubscribe()
			await cDependent.cleanup()
			await c.utils.close()
			await storage.cleanup()
		}
	})
for (const kind of ['memory'] as const)
	test(`${kind}: synchronous saved-cursor rejection cannot republish the invalid range`, async () => {
		const storage = await testStorage(kind)
		const options = { id: 'invalid-saved', scope: 'viewer', query, pageSize: 2 }
		const seed = kitCollection({
			...options,
			adapter: storage.store,
			client: restoreTransport(12).client,
		})
		await seed.preload()
		await seed.utils.awaitSync()
		await seed.loadMore()
		await seed.utils.close()
		await storage.reopen()
		const client: import('../src/sync').KitClient = {
			onUpdate(_ref, args, _yes, no) {
				// SAFETY: this transport only subscribes to the typed paginated query above.
				const opts = args.paginationOpts as { endCursor?: string }
				if (opts.endCursor !== undefined) no?.(new Error('InvalidCursor'))
				const release = () => {}
				return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
			},
		}
		const c = kitCollection({ ...options, adapter: storage.store, client })
		const cDependent = createLiveQueryCollection((q) => q.from({ row: c }))
		const cSubscription = cDependent.subscribeChanges(() => {})
		try {
			void c.preload()
			await c.utils.retryPersistence()
			expect(c.toArray).toEqual([])
			expect(cDependent.toArray).toEqual([])
			expect(c.utils.getState().status).toBe('loading')
			expect(await storage.store.entries('viewer')).toEqual([])
		} finally {
			cSubscription.unsubscribe()
			await cDependent.cleanup()
			await c.utils.close()
			await storage.cleanup()
		}
	})

for (const mode of ['split', 'nested', 'reset', 'refusal'] as const)
	test(`synchronous ${mode} during restore releases every watcher`, async () => {
		const active = new Set<number>()
		let serial = 0
		const c = cursorPages<{ _id: string }>({
			size: 2,
			key: (row) => row._id,
			maxBytes: 100000,
			publish: () => {},
			reset: () => {},
			fail: () => {
				c.stop()
			},
			subscribe(args, yes, no) {
				const id = ++serial
				active.add(id)
				// SAFETY: the cursor controller constructs these pagination options.
				const p = args.paginationOpts as { cursor: string | null; endCursor?: string }
				if (p.cursor === null && p.endCursor === 'b')
					yes({
						page: [],
						continueCursor: 'b',
						isDone: false,
						pageStatus: 'SplitRecommended',
						splitCursor: 'a',
					})
				else if (p.cursor === null && p.endCursor === 'a' && mode === 'nested')
					yes({
						page: [],
						continueCursor: 'a',
						isDone: false,
						pageStatus: 'SplitRequired',
						splitCursor: '0',
					})
				else if (p.endCursor === 'a' && (mode === 'reset' || mode === 'refusal'))
					no(new Error(mode === 'reset' ? 'InvalidCursor' : 'Unauthorized'))
				else yes({ page: [], continueCursor: p.endCursor ?? 'z', isDone: true })
				return () => {
					active.delete(id)
				}
			},
		})
		c.restore({
			version: 2,
			pages: [
				{ cursor: null, endCursor: 'b', continueCursor: 'b', rows: [], isDone: false },
				{ cursor: 'b', continueCursor: 'z', rows: [], isDone: true },
			],
		})
		await Promise.resolve()
		expect(active.size).toBe(
			mode === 'split' ? 3 : mode === 'nested' ? 4 : mode === 'reset' ? 1 : 0,
		)
		c.stop()
		expect(active.size).toBe(0)
	})
