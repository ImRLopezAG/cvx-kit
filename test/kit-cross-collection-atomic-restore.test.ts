// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'
import type { SyncPersistence } from '../src/sync/persistence'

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
		for (const producerReady of [false, true])
			for (const outboxOrder of ['pending', 'loaded'] as const)
				test(`${sdk} ${resultKind} producerReady=${producerReady} outbox=${outboxOrder}: cross-target prediction is atomic`, async () => {
					const storage = await testStorage('memory')
					const first = nativeClient(sdk)
					let restore = false,
						enteredOutbox = false
					let release!: () => void, loaded!: () => void
					const outboxLoaded = new Promise<void>((resolve) => {
						loaded = resolve
					})
					const outboxGate = new Promise<void>((resolve) => {
						release = resolve
					})
					const make = (net: ReturnType<typeof nativeClient>) => {
						const adapter: SyncPersistence = {
							...storage.store,
							async read(scope, key) {
								if (restore && outboxOrder === 'loaded') await outboxLoaded
								return storage.store.read(scope, key)
							},
							async outbox(scope, change, select) {
								if (restore) {
									enteredOutbox = true
									if (outboxOrder === 'pending') await outboxGate
								}
								const result = await storage.store.outbox!(scope, change, select)
								if (restore) loaded()
								return result
							},
						}

						const kit = createKit({ client: net.client, adapter, scope: 'A' })
						const rows =
							resultKind === 'page'
								? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
								: resultKind === 'object'
									? kit.collection({ id: 'rows', query: object })
									: kit.collection({ id: 'rows', query: list })
						const primary = kit.collection({
							id: 'commands',
							query: list,
							mutations: {
								rename: {
									mutation: rename,
									optimistic: (args, tx) => {
										tx.in(rows).update('one', (row) => {
											row.name = args.name
										})
									},
								},
							},
						})
						return { kit, rows, primary }
					}
					const cold = make(first)
					let warm: ReturnType<typeof make> | undefined
					let next: ReturnType<typeof nativeClient> | undefined
					let dependent: { cleanup(): Promise<void> } | undefined
					const stops: (() => void)[] = []
					try {
						void cold.rows.preload().catch(() => {})
						if (producerReady) void cold.primary.preload().catch(() => {})
						await tick()
						first.open()
						await expect.poll(() => first.adds().length).toBeGreaterThan(0)
						first.client.setAuth(
							async () => 'token-A',
							() => {},
						)
						await tick()
						const saved = { _id: 'one', name: 'saved' }
						for (const add of first.adds()) {
							first.transition(
								add.queryId,
								'success',
								'udfPath' in add && add.udfPath === 'atomic:pages'
									? { page: [saved], continueCursor: '', isDone: true }
									: 'udfPath' in add && add.udfPath === 'atomic:object'
										? saved
										: [saved],
							)
						}
						await cold.rows.utils.awaitSync()
						if (producerReady) await cold.primary.utils.awaitSync()
						first.disconnect()
						const reply = cold.primary.mutations.rename({ name: 'unsent' })
						void reply.catch(() => {})
						await reply.stored
						const admittedTargets = await storage.store.outbox!('A', (state) => {
							const entry = state.entries[0]
							if (!('targets' in entry) || !Array.isArray(entry.targets))
								throw new Error('Durable delivery entry must contain its captured targets')
							return [...entry.targets]
						})
						expect(admittedTargets).toEqual(producerReady ? ['commands', 'rows'] : ['commands'])
						await expect.poll(() => cold.rows.toArray[0]?.name).toBe('unsent')
						await cold.kit.close()
						await storage.reopen()
						restore = true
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
						const live = createLiveQueryCollection((q) =>
							q.from({ row: rows }).select(({ row }) => ({ ...row })),
						)
						dependent = live
						const changes = live.subscribeChanges(() => record('dependent', live.toArray))
						stops.push(() => changes.unsubscribe())
						const ready = rows.preload()
						await expect.poll(() => enteredOutbox).toBe(true)
						if (outboxOrder === 'pending') {
							await tick()
							expect(frames).toEqual([])
							expect(live.toArray).toEqual([])
							expect(rows.utils.getState().status).toBe('loading')
						}
						release()
						await ready
						await live.preload()
						await expect.poll(() => live.toArray[0]?.name).toBe('unsent')
						expect(frames.some((frame) => frame.seam === 'source')).toBe(true)
						expect(frames.some((frame) => frame.seam === 'dependent')).toBe(true)
						expect(frames.filter((frame) => frame.names.includes('saved'))).toEqual([])
						expect(rows.utils.getState().status).toBe('historical')
						expect(rows.utils.getWriteState().pendingCount).toBe(1)
						expect(next.mutations()).toEqual([])
					} finally {
						release()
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
