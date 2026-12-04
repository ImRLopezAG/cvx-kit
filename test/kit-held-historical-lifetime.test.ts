// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { refusalIdentity } from '../src/sync/refusal'
import { nativeClient } from './fixture-sync/native-client'
import type { SyncPersistence } from '../src/sync/persistence'

type Row = { _id: string; name: string }
const list = makeFunctionReference<'query', {}, Row[]>('heldLifetime:list')
const object = makeFunctionReference<'query', {}, Row | null>('heldLifetime:object')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('heldLifetime:pages')
const rename = makeFunctionReference<'mutation', { name: string }, null>('heldLifetime:rename')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 12; i++) await tick()
}
const resultKinds = ['array', 'object', 'page'] as const

const events = [
	'server-refusal',
	'peer-refusal',
	'query-failure',
	'scope-null',
	'purge',
	'close',
	'live',
	'viewer-B',
] as const
// Every event runs on both SDKs; the result kind rotates so each SDK × kind pair
// meets several events.
for (const [s, sdk] of (['simple', 'react'] as const).entries())
	for (const [e, event] of events.entries())
		for (const resultKind of [resultKinds[(e + s) % resultKinds.length]])
			test(`${sdk} ${resultKind}: held historical publication cannot undo ${event}`, async () => {
				const raw = memoryAdapter()
				const first = nativeClient(sdk)
				const channel = createMemoryInvalidationChannel()
				const value = (name: string) => {
					const row = { _id: 'one', name }
					return resultKind === 'page'
						? { page: [row], continueCursor: '', isDone: true }
						: resultKind === 'object'
							? row
							: [row]
				}
				const declare = (kit: ReturnType<typeof createKit>) => {
					// A prediction-capable declaration deliberately retains the restore barrier,
					// even when a read-only kit no longer needs to await the outbox.
					const common = {
						id: 'rows',
						isRefusal: event === 'query-failure' ? () => false : undefined,
					}
					const mutations = {
						rename: {
							mutation: rename,
							optimistic: (
								args: { name: string },
								tx: { update(key: string, update: (row: Row) => void): void },
							) =>
								tx.update('one', (row) => {
									row.name = args.name
								}),
						},
					}
					return resultKind === 'page'
						? kit.collection({ ...common, query: pages, pageSize: 2, mutations })
						: resultKind === 'object'
							? kit.collection({ ...common, query: object, mutations })
							: kit.collection({ ...common, query: list, mutations })
				}
				const cold = createKit({ client: first.client, adapter: raw, scope: 'A' })
				const coldRows = declare(cold)
				let release!: () => void
				const held = new Promise<void>((resolve) => {
					release = resolve
				})
				let outboxCalls = 0
				const adapter: SyncPersistence = {
					...raw,
					async outbox(scope, change, select) {
						outboxCalls++
						await held
						return raw.outbox!(scope, change, select)
					},
				}
				const net = nativeClient(sdk)
				let warm: ReturnType<typeof createKit> | undefined
				let stopRows: (() => void) | undefined
				let stopState: (() => void) | undefined
				let lifecycle: Promise<unknown> | undefined
				try {
					void coldRows.preload().catch(() => {})
					await settle()
					first.open()
					first.client.setAuth(
						async () => 'A',
						() => {},
					)
					await settle()
					first.transition(first.adds().at(-1)!.queryId, 'success', value('saved-A'))
					await coldRows.utils.awaitSync()
					await expect.poll(async () => (await raw.entries('A')).length).toBeGreaterThan(0)
					await cold.close()
					warm = createKit({ client: net.client, adapter, channel, scope: 'A' })
					const rows = declare(warm)
					const frames: { status: string; names: string[] }[] = []
					const record = () =>
						frames.push({
							status: rows.utils.getState().status,
							names: rows.toArray.map((row) => row.name),
						})
					const changes = rows.subscribeChanges(record)
					stopRows = () => changes.unsubscribe()
					stopState = rows.utils.subscribeState(record)
					void rows.preload().catch(() => {})
					// Prove the saved base is committed internally while its publication is held.
					await expect.poll(() => rows.toArray.map((row) => row.name)).toEqual(['saved-A'])
					await expect.poll(() => outboxCalls).toBeGreaterThan(0)
					expect(rows.utils.getState().status).toBe('loading')
					expect(frames.some((frame) => frame.names.includes('saved-A'))).toBe(false)
					net.open()
					net.client.setAuth(
						async () => 'A',
						() => {},
					)
					await settle()
					const queryId = net.adds().at(-1)!.queryId
					if (event === 'server-refusal' || event === 'peer-refusal' || event === 'query-failure') {
						if (event === 'server-refusal' || event === 'query-failure')
							net.transition(queryId, 'failure')
						else
							channel.publish({
								scope: 'A',
								origin: 'peer',
								kind: 'invalidate',
								identity: refusalIdentity(
									'A',
									resultKind === 'page'
										? 'heldLifetime:pages'
										: resultKind === 'object'
											? 'heldLifetime:object'
											: 'heldLifetime:list',
									{},
								),
							})
						// This is the first server outcome, never success followed by refusal.
						const expectedStatus = event === 'query-failure' ? 'stale' : 'error'
						const expectedNames = event === 'query-failure' ? ['saved-A'] : []
						await expect.poll(() => rows.utils.getState().status).toBe(expectedStatus)
						expect(rows.toArray.map((row) => row.name)).toEqual(expectedNames)
						const error = rows.utils.getState().error
						expect(error).toMatchObject({
							code: event === 'peer-refusal' ? 'QUERY_REFUSED' : 'FORBIDDEN',
						})
						await expect(rows.utils.awaitSync()).rejects.toBe(error)
						frames.length = 0
						release()
						await settle()
						expect.soft(rows.utils.getState()).toMatchObject({ status: expectedStatus, error })
						expect.soft(rows.toArray.map((row) => row.name)).toEqual(expectedNames)
						expect
							.soft(
								frames.every(
									(frame) =>
										frame.status === expectedStatus && frame.names.join() === expectedNames.join(),
								),
							)
							.toBe(true)
						await expect(rows.utils.awaitSync()).rejects.toBe(error)
					} else {
						if (event === 'live') {
							net.transition(queryId, 'success', value('live-A'))
							await expect.poll(() => rows.utils.getState().status).toBe('live')
						} else if (event === 'purge') lifecycle = warm.purge().catch(() => {})
						else if (event === 'close') lifecycle = warm.close()
						else {
							lifecycle = warm.setScope(null)
							if (event === 'viewer-B') {
								void lifecycle.catch(() => {})
								net.client.setAuth(
									async () => 'B',
									() => {},
								)
								await settle()
								lifecycle = warm.setScope('B')
							}
						}
						await settle()
						frames.length = 0
						release()
						await lifecycle
						await settle()
						expect(frames.some((frame) => frame.names.includes('saved-A'))).toBe(false)
						if (event === 'live') {
							expect(rows.toArray.map((row) => row.name)).toEqual(['live-A'])
							expect(rows.utils.getState().status).toBe('live')
						} else {
							expect(rows.toArray).toEqual([])
							if (event === 'viewer-B') {
								net.transition(net.adds().at(-1)!.queryId, 'success', value('live-B'))
								await expect.poll(() => rows.toArray.map((row) => row.name)).toEqual(['live-B'])
							}
						}
					}
					expect(net.mutations()).toEqual([])
				} finally {
					release()
					stopRows?.()
					stopState?.()
					await lifecycle?.catch(() => {})
					await warm?.close().catch(() => {})
					await cold.close().catch(() => {})
					await net.client.close()
					await first.client.close()
				}
			})
