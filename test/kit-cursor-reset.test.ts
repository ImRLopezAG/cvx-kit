// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
/* oxlint-disable anti-slop/no-unknown-parameters -- Controlled native transport exercises the reset before a replacement answer. */
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string; name: string }[]; continueCursor: string; isDone: boolean }
>('rows:pages')
const mutation = makeFunctionReference<'mutation', {}, null>('rows:patch')
for (const kind of storageKinds)
	for (const reload of [false, true])
		test(`${kind}: cursor reset clears readiness and saved range before replacement, reload=${reload}`, async () => {
			const s = await testStorage(kind)
			const watches = new Set<{ yes(value: unknown): void; no(error: Error): void }>()
			const client: KitClient = {
				onUpdate(_ref, _args, receive, error) {
					// SAFETY: only this test's page query subscribes to this controlled transport.
					const watch = { yes: receive as (value: unknown) => void, no: error! }
					watches.add(watch)
					const release = () => {
						watches.delete(watch)
					}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
				mutation: async () => new Promise(() => {}),
			}
			const open = (wire: KitClient) =>
				kitCollection({
					id: 'pages',
					query,
					pageSize: 2,
					client: wire,
					scope: 'reset',
					adapter: s.store,
					mutations: {
						patch: {
							mutation,
							optimistic: (_args, tx) =>
								tx.update('old', (row) => {
									row.name = 'predicted'
								}),
						},
					},
				})
			const c = open(client)
			const derived = createLiveQueryCollection((q) => q.from({ row: c }))
			const dependent = derived.subscribeChanges(() => {})
			try {
				void c.preload()
				;[...watches][0].yes({
					page: [{ _id: 'old', name: 'before' }],
					continueCursor: 'next',
					isDone: false,
				})
				await c.utils.awaitSync()
				if (!reload) {
					void c.mutations.patch().catch(() => {})
					await expect.poll(() => c.get('old')?.name).toBe('predicted')
					await expect.poll(() => derived.get('old')?.name).toBe('predicted')
				}
				;[...watches][0].no(new Error('InvalidCursor: source changed'))
				expect(c.toArray).toEqual([])
				expect(derived.toArray).toEqual([])
				expect(c.utils.getState()).toMatchObject({ status: 'loading', hasMore: false })
				let ready = false
				void c.utils.awaitSync().then(
					() => {
						ready = true
					},
					() => {},
				)
				await Promise.resolve()
				expect(ready).toBe(false)
				if (reload) {
					await c.utils.close()
					expect(await s.store.entries('reset')).toEqual([])
					const offline = open({
						...client,
						connectionState: () => ({ isWebSocketConnected: false }),
					})
					const offlineDependent = createLiveQueryCollection((q) => q.from({ row: offline }))
					const offlineSubscription = offlineDependent.subscribeChanges(() => {})
					void offline.preload()
					await offline.utils.retryPersistence()
					expect(offline.toArray).toEqual([])
					expect(offlineDependent.toArray).toEqual([])
					expect(offline.utils.getState().status).toBe('loading')
					offlineSubscription.unsubscribe()
					await offlineDependent.cleanup()
					await offline.utils.close()
				} else {
					;[...watches][0].yes({
						page: [{ _id: 'old', name: 'fresh' }],
						continueCursor: '',
						isDone: true,
					})
					await c.utils.awaitSync()
					expect(c.toArray.map((row) => row.name)).toEqual(['predicted'])
					expect(derived.toArray.map((row) => row.name)).toEqual(['predicted'])
					expect(c.utils.getState()).toMatchObject({ status: 'live', hasMore: false })
				}
			} finally {
				dependent.unsubscribe()
				await derived.cleanup()
				await c.utils.close()
				await s.cleanup()
			}
		})
