// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import type { SyncPersistence } from '../src/sync/persistence'

type Row = { _id: string; name: string }
const list = makeFunctionReference<'query', {}, Row[]>('latePrediction:list')
const object = makeFunctionReference<'query', {}, Row | null>('latePrediction:object')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('latePrediction:pages')
const commandQuery = makeFunctionReference<'query', {}, Row[]>('latePrediction:commands')
const rename = makeFunctionReference<'mutation', { name: string }, null>('latePrediction:rename')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 12; i++) await tick()
}
async function closeNative(net: ReturnType<typeof nativeClient>) {
	const closing = net.client.close()
	try {
		net.open()
	} catch {}
	await closing
}

for (const sdk of ['simple', 'react'] as const)
	for (const resultKind of ['array', 'object', 'page'] as const)
		for (const producerSnapshot of ['present', 'absent'] as const)
			for (const outbox of ['pending', 'loaded'] as const)
				for (const guard of resultKind === 'array' &&
				producerSnapshot === 'absent' &&
				outbox === 'pending'
					? (['none', 'scope-null', 'close'] as const)
					: (['none'] as const))
					test(`${sdk} ${resultKind} producer snapshot ${producerSnapshot} outbox ${outbox} guard ${guard}: late declaration restores cross-target prediction offline`, async () => {
						const raw = memoryAdapter()
						let restoring = false,
							enteredOutbox = false,
							completedOutbox = false
						let release!: () => void
						const gate = new Promise<void>((resolve) => {
							release = resolve
						})
						const adapter: SyncPersistence = {
							...raw,
							async outbox(scope, change, select) {
								if (restoring) {
									enteredOutbox = true
									await gate
								}
								const answer = await raw.outbox!(scope, change, select)
								if (restoring) completedOutbox = true
								return answer
							},
						}
						const declare = (net: ReturnType<typeof nativeClient>) => {
							const kit = createKit({ client: net.client, adapter, scope: 'A' })
							const rows =
								resultKind === 'page'
									? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
									: resultKind === 'object'
										? kit.collection({ id: 'rows', query: object })
										: kit.collection({ id: 'rows', query: list })
							const register = () =>
								kit.collection({
									id: 'commands',
									query: commandQuery,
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
							return { kit, rows, register }
						}
						const first = nativeClient(sdk)
						const cold = declare(first)
						const coldCommands = cold.register()
						let next: ReturnType<typeof nativeClient> | undefined
						let warm: ReturnType<typeof declare> | undefined
						let dependent: { cleanup(): Promise<void> } | undefined
						const stops: (() => void)[] = []
						try {
							void cold.rows.preload().catch(() => {})
							if (producerSnapshot === 'present') void coldCommands.preload().catch(() => {})
							await settle()
							first.open()
							first.client.setAuth(
								async () => 'viewer-A',
								() => {},
							)
							await settle()
							const saved = { _id: 'one', name: 'saved' }
							for (const add of first.adds()) {
								const path = 'udfPath' in add ? add.udfPath : undefined
								first.transition(
									add.queryId,
									'success',
									path === 'latePrediction:commands'
										? []
										: path === 'latePrediction:pages'
											? { page: [saved], continueCursor: '', isDone: true }
											: path === 'latePrediction:object'
												? saved
												: [saved],
								)
							}
							await cold.rows.utils.awaitSync()
							if (producerSnapshot === 'present') await coldCommands.utils.awaitSync()
							first.disconnect()
							const reply = coldCommands.mutations.rename!({ name: 'unsent' })
							void reply.catch(() => {})
							await reply.stored
							await expect.poll(() => cold.rows.toArray[0]?.name).toBe('unsent')
							const admitted = await raw.outbox!('A', (state) =>
								state.entries.map((entry) => ({ ...entry })),
							)
							expect(admitted).toHaveLength(1)
							expect(admitted[0]).toMatchObject({ collectionId: 'commands', delivery: 'queued' })
							expect(first.mutations()).toEqual([])
							await cold.kit.close()
							const snapshots = await raw.entries('A')
							expect(snapshots.some((entry) => JSON.parse(entry.key)[4] === 'commands')).toBe(
								producerSnapshot === 'present',
							)
							restoring = true
							if (outbox === 'loaded') release()
							next = nativeClient(sdk)
							warm = declare(next)
							const rows = warm.rows
							const frames: { seam: string; names: string[] }[] = []
							const record = (seam: string, values = rows.toArray) => {
								if (values.length) frames.push({ seam, names: values.map((row) => row.name) })
							}
							const source = rows.subscribeChanges(() => record('source'))
							stops.push(() => source.unsubscribe())
							const live = createLiveQueryCollection((q) =>
								q.from({ row: rows }).select(({ row }) => ({ ...row })),
							)
							dependent = live
							const projection = live.subscribeChanges(() => record('dependent', live.toArray))
							stops.push(() => projection.unsubscribe())
							await rows.preload()
							await live.preload()
							await expect.poll(() => enteredOutbox).toBe(true)
							if (outbox === 'loaded') await expect.poll(() => completedOutbox).toBe(true)
							else expect(completedOutbox).toBe(false)
							expect(rows.utils.getState().status).toBe('historical')
							expect(live.toArray.map((row) => row.name)).toEqual(['saved'])
							expect(
								frames.some((frame) => frame.seam === 'source' && frame.names[0] === 'saved'),
							).toBe(true)
							// Deliberately late: the saved first frame has already been observed.
							const commands = warm.register()
							if (guard !== 'none') {
								const changing = guard === 'scope-null' ? warm.kit.setScope(null) : warm.kit.close()
								void changing.catch(() => {})
								await settle()
								expect(rows.toArray).toEqual([])
								release()
								await changing
								await settle()
								expect(rows.toArray).toEqual([])
								expect(live.toArray).toEqual([])
								expect(frames.some((frame) => frame.names.includes('unsent'))).toBe(false)
								expect(next.mutations()).toEqual([])
								expect(await raw.outbox!('A', (state) => state.entries.length)).toBe(1)
								return
							}
							release()
							await expect.poll(() => completedOutbox).toBe(true)
							expect(commands.utils.getWriteState()).toMatchObject({
								pendingCount: 1,
								canDeliver: false,
							})
							expect(next.mutations()).toEqual([])
							await expect
								.poll(() => live.toArray.map((row) => row.name), { timeout: 500 })
								.toEqual(['unsent'])
							expect(rows.toArray.map((row) => row.name)).toEqual(['unsent'])
							expect(
								frames.some((frame) => frame.seam === 'source' && frame.names[0] === 'unsent'),
							).toBe(true)
							expect(
								frames.some((frame) => frame.seam === 'dependent' && frame.names[0] === 'unsent'),
							).toBe(true)
							expect(rows.utils.getState().status).toBe('historical')
							expect(commands.utils.getWriteState()).toMatchObject({
								pendingCount: 1,
								canDeliver: false,
							})
							expect(rows.utils.getWriteState().predictionErrors).toEqual([])
							expect(next.mutations()).toEqual([])
						} finally {
							release()
							for (const stop of stops) stop()
							await dependent?.cleanup()
							await warm?.kit.close()
							await cold.kit.close()
							if (next) await closeNative(next)
							await closeNative(first)
						}
					})
