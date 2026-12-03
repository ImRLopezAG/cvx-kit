// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { deliveryQueue, type DeliveryWrite } from '../src/sync/delivery'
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
		for (const stage of ['outbox', 'base', 'late'] as const)
			for (const removedIndex of [0, 1])
				for (const outcome of ['ack', 'reject', 'discard'] as const)
					test(`${sdk} ${resultKind} ${stage} index=${removedIndex}: ${outcome} during preparation never reapplies a settled prediction`, async () => {
						const storage = await testStorage('memory')
						const first = nativeClient(sdk)
						let restore = false,
							enteredOutbox = false,
							terminal = false
						const appliedAfterTerminal: string[] = []
						let peer: ReturnType<typeof deliveryQueue> | undefined
						let release!: () => void
						const outboxGate = new Promise<void>((resolve) => {
							release = resolve
						})
						const adapter: SyncPersistence = {
							...storage.store,
							async read(scope, key) {
								if (restore && stage !== 'outbox' && JSON.parse(key)[4] === 'commands') {
									enteredOutbox = true
									await outboxGate
								}
								return storage.store.read(scope, key)
							},
							async outbox(scope, change, select) {
								if (restore && stage === 'outbox') {
									enteredOutbox = true
									await outboxGate
								}
								return storage.store.outbox!(scope, change, select)
							},
						}
						const make = (net: ReturnType<typeof nativeClient>) => {
							const kit = createKit({
								client: net.client,
								adapter: net === first ? storage.store : adapter,
								scope: 'A',
							})
							const rows =
								resultKind === 'page'
									? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
									: resultKind === 'object'
										? kit.collection({ id: 'rows', query: object })
										: kit.collection({ id: 'rows', query: list })
							const register = () =>
								kit.collection({
									id: 'commands',
									query: list,
									mutations: {
										rename: {
											mutation: rename,
											optimistic: (args, tx) => {
												if (
													restore &&
													terminal &&
													args.name === (removedIndex === 0 ? 'unsent' : 'discarded')
												)
													appliedAfterTerminal.push(args.name)
												tx.in(rows).update('one', (row) => {
													row.name = args.name
												})
											},
										},
									},
								})
							return { kit, rows, register }
						}
						const cold = make(first)
						const primary = cold.register()
						let warm: ReturnType<typeof make> | undefined
						let next: ReturnType<typeof nativeClient> | undefined
						let dependent: { cleanup(): Promise<void> } | undefined
						const stops: (() => void)[] = []
						try {
							void cold.rows.preload().catch(() => {})
							// Leave the producer without a loaded base when admitting the write.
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
							first.disconnect()
							const reply = primary.mutations.rename({ name: 'unsent' })
							void reply.catch(() => {})
							await reply.stored
							await expect.poll(() => cold.rows.toArray[0]?.name).toBe('unsent')
							const second = primary.mutations.rename({ name: 'discarded' })
							void second.catch(() => {})
							await second.stored
							// SAFETY: both entries were admitted by the delivery mutation immediately above.
							const secondEntry = (await storage.store.outbox!('A', (s) =>
								structuredClone(s.entries[removedIndex]!),
							)) as DeliveryWrite
							const discardId = secondEntry.id
							await expect.poll(() => cold.rows.toArray[0]?.name).toBe('discarded')
							// Keep the admitted owner alive and offline while another client restores.
							restore = true
							next = nativeClient(sdk)
							warm = make(next)
							if (stage !== 'late') warm.register()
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
							if (stage === 'late') {
								await ready
								await live.preload()
								expect(live.toArray[0]?.name).toBe('saved')
								warm.register()
							}
							await expect.poll(() => enteredOutbox).toBe(true)
							if (outcome === 'discard')
								await (stage === 'outbox' ? cold.rows : rows).utils.discardWrite(discardId)
							else {
								// Older durable writes can settle on a peer while restoration is held.
								await storage.store.outbox!('A', (s) => {
									const entry = s.entries.find((e) => e.id === discardId)!
									Reflect.deleteProperty(entry, 'issuedBy')
								})
								peer = deliveryQueue({
									storage: {
										...storage.store,
										outbox: (scope, change) =>
											storage.store.outbox!(scope, change, { ids: [discardId], failed: true }),
									},
									scope: 'A',
									online: () => true,
									ledger: (a) => a(),
									retryMs: 100000,
									execute: async () => {
										if (outcome === 'reject') throw new Error('peer rejected')
										return null
									},
								})
								// A point-selected peer processes only the terminal record; the
								// earlier unrelated proposal stays queued and offline.
								peer.register(secondEntry.fingerprint, {
									targets: new Set(['commands']),
									activate: (_args, _id, answer) => answer(),
									landed: async () => false,
									confirmed() {},
								})
								await peer.flush()
								if (stage !== 'outbox') await rows.utils.retryPersistence()
							}
							expect(
								await storage.store.outbox!('A', (s) => s.entries.map((e) => e.id)),
							).not.toContain(discardId)
							terminal = true
							// Finish the held producer snapshot read only after discard commits.
							release()
							await ready
							await live.preload()
							await expect.poll(() => live.toArray[0]?.name).not.toBe('saved')
							expect(appliedAfterTerminal).toEqual([])
							expect(live.toArray[0]?.name).toBe(removedIndex === 0 ? 'discarded' : 'unsent')
							expect(frames.some((frame) => frame.seam === 'source')).toBe(true)
							expect(frames.some((frame) => frame.seam === 'dependent')).toBe(true)
							if (stage !== 'late')
								expect(frames.filter((frame) => frame.names.includes('saved'))).toEqual([])
							expect(
								frames.filter((frame) =>
									frame.names.includes(removedIndex === 0 ? 'unsent' : 'discarded'),
								),
							).toEqual([])
							expect(rows.utils.getState().status).toBe('historical')
							expect(rows.utils.getWriteState().pendingCount).toBe(1)
							expect(next.mutations()).toEqual([])
						} finally {
							release()
							for (const stop of stops) stop()
							await dependent?.cleanup()
							await warm?.kit.close().catch(() => {})
							await peer?.close()
							if (next) {
								const closing = next.client.close()
								try {
									next.open()
								} catch {}
								await closing
							}
							await cold.kit.close().catch(() => {})
							const closing = first.client.close()
							try {
								first.open()
							} catch {}
							await closing
							await storage.cleanup()
						}
					})
