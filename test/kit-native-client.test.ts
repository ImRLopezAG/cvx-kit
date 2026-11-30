// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { clientBoundary, LocalClientError } from '../src/sync/client'
import { kitCollection, type KitClient } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { restoreTransport } from './fixture-sync/restore'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:list')
for (const sdk of ['simple', 'react'] as const)
	for (const read of ['query', 'subscription'] as const)
		for (const outcome of ['failure', 'success', 'local-close'] as const)
			test(`${sdk}: native ${read} preserves ${outcome} immediately before close`, async () => {
				const net = nativeClient(sdk),
					boundary = clientBoundary(net.client)
				let release = () => {}
				const result =
					read === 'query'
						? boundary.query!(query, {})
						: new Promise((resolve, reject) => {
								if ('onUpdate' in boundary) release = boundary.onUpdate(query, {}, resolve, reject)
							})
				const settled = result.then(
					(value) => ({ value }),
					(error) => ({ error }),
				)
				net.open()
				try {
					const id = net.adds()[0]!.queryId
					if (outcome !== 'local-close') {
						net.transition(id, outcome, [{ _id: 'server' }])
						if (read === 'query')
							expect(net.removes().map((remove) => remove.queryId)).toContain(id)
					}
					await net.client.close()
					const answer = await settled
					if (outcome === 'success') expect(answer).toEqual({ value: [{ _id: 'server' }] })
					else {
						expect(answer).toHaveProperty('error')
						if ('error' in answer) {
							expect(answer.error instanceof LocalClientError).toBe(outcome === 'local-close')
							if (outcome === 'failure') expect(answer.error.data).toEqual({ code: 'FORBIDDEN' })
						}
					}
				} finally {
					release()
					await net.client.close()
				}
			})

const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { numItems: number; cursor: string | null } },
	{ page: { _id: string; value: number }[]; continueCursor: string; isDone: boolean }
>('rows:pages')
const mutation = makeFunctionReference<'mutation', {}, string>('rows:write')
for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		for (const outcome of ['failure', 'local-close'] as const)
			test(`${kind}: ${sdk} paginated recovery ${outcome} has separate fresh args and durable cache provenance`, async () => {
				const storage = await testStorage(kind),
					seedNet = restoreTransport(4)
				const common = {
					id: 'rows',
					scope: 'native-recovery',
					query: pages,
					pageSize: 2,
					adapter: storage.store,
					mutations: { write: mutation },
				}
				const seed = kitCollection({ ...common, client: seedNet.client })
				await seed.preload()
				await seed.utils.awaitSync()
				await seed.loadMore()
				await seed.utils.close()
				await storage.store.outbox!(common.scope, (state) => {
					const entry: DeliveryWrite = {
						id: 'sent',
						name: 'rows:write',
						args: '{}',
						fingerprint: 'rows\nwrite\nrows:write',
						createdAt: 1,
						collectionId: 'rows',
						targets: ['rows'],
						delivery: 'sent',
						sentBy: 'dead-owner',
					}
					state.entries.push(entry)
				})
				const net = nativeClient(sdk),
					rows = kitCollection({ ...common, client: net.client })
				try {
					await rows.preload()
					expect(rows.toArray).toHaveLength(4)
					net.open()
					await expect
						.poll(() => net.adds().filter((add) => !('id' in add.args[0]!.paginationOpts!)).length)
						.toBe(1)
					const fresh = net.adds().find((add) => !('id' in add.args[0]!.paginationOpts!))!
					const active = net.adds().filter((add) => add.queryId !== fresh.queryId)
					expect(active).toHaveLength(2)
					expect(active.every((add) => 'id' in add.args[0]!.paginationOpts!)).toBe(true)
					if (outcome === 'failure') net.transition(fresh.queryId, 'failure')
					await net.client.close()
					await expect
						.poll(() => rows.utils.getState().status)
						.toBe(outcome === 'failure' ? 'error' : 'stale')
					expect(rows.toArray).toHaveLength(outcome === 'failure' ? 0 : 4)
					await rows.utils.close()
					expect(await storage.store.entries(common.scope)).toHaveLength(
						outcome === 'failure' ? 0 : 1,
					)
					await storage.reopen()
					const offlineNet = nativeClient(sdk)
					offlineNet.open()
					await offlineNet.client.close()
					const offline = kitCollection({
						...common,
						adapter: storage.store,
						client: offlineNet.client,
					})
					try {
						void offline.preload().catch(() => {})
						if (outcome === 'local-close') await expect.poll(() => offline.toArray.length).toBe(4)
						await new Promise<void>((resolve) => setImmediate(resolve))
						expect(offline.toArray).toHaveLength(outcome === 'failure' ? 0 : 4)
					} finally {
						await offline.utils.close()
					}
				} finally {
					await rows.utils.close()
					await net.client.close()
					await storage.cleanup()
				}
			})

for (const timing of ['synchronous', 'cached', 'close'] as const)
	for (const outcome of ['success', 'failure'] as const)
		test(`one-shot watcher releases once on ${timing} ${outcome}`, async () => {
			let releases = 0
			const failure = new Error('server refusal')
			const client: KitClient & { close(): void } = {
				onUpdate(_ref, _args, receive, fail) {
					if (timing === 'synchronous') {
						if (outcome === 'failure') fail?.(failure)
						else receive([])
					}
					const release = () => {
						releases++
					}
					return Object.assign(release, {
						unsubscribe: release,
						getCurrentValue() {
							if (timing !== 'cached') return undefined
							if (outcome === 'failure') throw failure
							return []
						},
					})
				},
				query: async () => {
					throw new Error('must use watcher')
				},
				close() {},
			}
			const boundary = clientBoundary(client)
			const result = boundary.query!(query, {}).catch((error) => error)
			if (timing === 'close') client.close()
			expect(await result).toEqual(
				timing === 'close' ? expect.any(LocalClientError) : outcome === 'failure' ? failure : [],
			)
			expect(releases).toBe(1)
			client.close()
			expect(releases).toBe(1)
		})
