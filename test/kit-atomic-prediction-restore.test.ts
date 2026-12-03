// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'

type Row = { _id: string; name: string }
const list = makeFunctionReference<'query', {}, Row[]>('atomic:list')
const object = makeFunctionReference<'query', {}, Row | null>('atomic:object')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('atomic:pages')
const rename = makeFunctionReference<'mutation', { name: string }, null>('atomic:rename')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const sdk of ['simple', 'react'] as const)
	for (const resultKind of ['array', 'object', 'page'] as const)
		for (const kind of storageKinds)
			test(`${sdk} ${resultKind} ${kind}: first restored subscriber value includes queued prediction`, async () => {
				const storage = await testStorage(kind)
				const first = nativeClient(sdk)
				const make = (net: ReturnType<typeof nativeClient>) => {
					const kit = createKit({ client: net.client, adapter: storage.store, scope: 'A' })
					const mutations = {
						rename: {
							mutation: rename,
							optimistic: (
								args: { name: string },
								tx: { update(key: string, change: (row: Row) => void): void },
							) =>
								tx.update('one', (row) => {
									row.name = args.name
								}),
						},
					}
					const rows =
						resultKind === 'page'
							? kit.collection({ id: 'rows', query: pages, pageSize: 2, mutations })
							: resultKind === 'object'
								? kit.collection({ id: 'rows', query: object, mutations })
								: kit.collection({ id: 'rows', query: list, mutations })
					return { kit, rows }
				}
				const cold = make(first)
				let warm: ReturnType<typeof make> | undefined
				let next: ReturnType<typeof nativeClient> | undefined
				let dependent: ReturnType<typeof createLiveQueryCollection<Row>> | undefined
				const stops: (() => void)[] = []
				try {
					void cold.rows.preload().catch(() => {})
					await tick()
					first.open()
					await expect.poll(() => first.adds().length).toBeGreaterThan(0)
					first.client.setAuth(
						async () => 'token-A',
						() => {},
					)
					await tick()
					const saved = { _id: 'one', name: 'saved' }
					first.transition(
						first.adds().at(-1)!.queryId,
						'success',
						resultKind === 'page'
							? { page: [saved], continueCursor: '', isDone: true }
							: resultKind === 'object'
								? saved
								: [saved],
					)
					await cold.rows.utils.awaitSync()
					first.disconnect()
					const reply = cold.rows.mutations.rename({ name: 'unsent' })
					void reply.catch(() => {})
					await reply.stored
					await expect.poll(() => cold.rows.toArray[0]?.name).toBe('unsent')
					await cold.kit.close()
					await storage.reopen()
					next = nativeClient(sdk)
					warm = make(next)
					const rows = warm.rows
					const frames: { seam: string; names: string[] }[] = []
					const record = (seam: string, values = rows.toArray) => {
						if (values.length) frames.push({ seam, names: values.map((row) => row.name) })
					}
					const source = rows.subscribeChanges(() => record('source'))
					stops.push(() => source.unsubscribe())
					stops.push(rows.utils.subscribeState(() => record('state')))
					dependent = createLiveQueryCollection((q) =>
						q.from({ row: rows }).select(({ row }) => ({ ...row })),
					)
					const live = dependent
					const changes = live.subscribeChanges(() => record('dependent', live.toArray))
					stops.push(() => changes.unsubscribe())
					await rows.preload()
					await live.preload()
					await expect.poll(() => live.toArray[0]?.name).toBe('unsent')
					expect(frames.some((frame) => frame.seam === 'source')).toBe(true)
					expect(frames.some((frame) => frame.seam === 'dependent')).toBe(true)
					expect(frames.filter((frame) => frame.names.includes('saved'))).toEqual([])
					expect(rows.utils.getState().status).toBe('historical')
					expect(rows.utils.getWriteState().pendingCount).toBe(1)
					expect(next.mutations()).toEqual([])
				} finally {
					for (const stop of stops) stop()
					await dependent?.cleanup()
					await warm?.kit.close()
					if (next) {
						const closing = next.client.close()
						try {
							next.open()
						} catch {}
						await closing
					}
					await cold.kit.close()
					const closing = first.client.close()
					try {
						first.open()
					} catch {}
					await closing
					await storage.cleanup()
				}
			})
