// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createLiveQueryCollection } from '@tanstack/db'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'

type Row = { _id: string; name: string }
const list = makeFunctionReference<'query', {}, Row[]>('atomic:list')
const one = makeFunctionReference<'query', {}, Row | null>('atomic:one')
const page = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('atomic:page')
const rows = [{ _id: 'saved', name: 'saved' }]
for (const kind of storageKinds)
	for (const responseKind of ['list', 'object', 'paginated'] as const)
		for (const warm of [false, true])
			test(`${kind}: ${responseKind} ${warm ? 'warm' : 'cold'} publishes final status with rows`, async () => {
				const storage = await testStorage(kind)
				const result =
					responseKind === 'object'
						? rows[0]
						: responseKind === 'paginated'
							? { page: rows, continueCursor: '', isDone: true }
							: rows
				let receive = () => {}
				const client: KitClient = {
					onUpdate(_ref, _args, yes) {
						// SAFETY: this controlled transport sends only the declared fixture query's result.
						receive = () => yes(result as never)
						const release = () => {}
						return Object.assign(release, {
							unsubscribe: release,
							getCurrentValue: () => undefined,
						})
					},
				}
				const open = () => {
					const options = { id: 'atomic', scope: 'viewer', adapter: storage.store, client }
					if (responseKind === 'paginated')
						return kitCollection({ ...options, query: page, pageSize: 2 })
					if (responseKind === 'object') return kitCollection({ ...options, query: one })
					return kitCollection({ ...options, query: list })
				}
				if (warm) {
					const seed = open()
					void seed.preload()
					receive()
					await seed.utils.awaitSync()
					await seed.utils.close()
					await storage.reopen()
				}
				const c = open()
				const derived = createLiveQueryCollection((q) => q.from({ row: c }))
				const frames: { via: string; status: string; count: number }[] = []
				const record = (via: string, count = c.toArray.length) =>
					frames.push({ via, status: c.utils.getState().status, count })
				const offState = c.utils.subscribeState(() => record('state'))
				const offRows = c.subscribeChanges(() => record('rows'))
				const offQuery = derived.subscribeChanges(() => record('query', derived.toArray.length))
				try {
					void derived.preload()
					if (!warm) receive()
					await expect.poll(() => c.utils.getState().status).toBe(warm ? 'historical' : 'live')
					await derived.preload()
					expect(
						frames.filter((f) => ['historical', 'live'].includes(f.status) && f.count !== 1),
					).toEqual([])
					expect(frames.some((f) => f.via === 'query' && f.count === 1)).toBe(true)
				} finally {
					offState()
					offRows.unsubscribe()
					offQuery.unsubscribe()
					await derived.cleanup()
					await c.utils.close()
					await storage.cleanup()
				}
			})
