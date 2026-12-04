// @vitest-environment node
import { count, createLiveQueryCollection, eq } from '@tanstack/db'
import { makeFunctionReference } from 'convex/server'
import { IDBFactory } from 'fake-indexeddb'
import { expect, test, vi } from 'vite-plus/test'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'
import { PersistenceUnavailableError } from '../src/sync/unavailable'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('leaveInvariant:rows')
const key = JSON.stringify([
	1,
	'A',
	'collection',
	'leaveInvariant:rows',
	'rows',
	null,
	'',
	'{}',
	true,
])
const secret = [{ _id: 'A-secret' }]
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
const states = [
	'loading',
	'historical',
	'live',
	'storage-replaced',
	'peer-retired',
	'storage-unavailable',
	'awaiting-confirmed',
	'failed-open',
] as const
const endings = ['null', 'held-B', 'purge'] as const
function gate() {
	let release!: () => void
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

/** Inspect snapshots, never deleted-row payloads. Callbacks collect failures so late delivery is tested too. */
function leavingInvariant(
	collections: Record<
		string,
		{
			readonly toArray: object[]
			subscribeChanges: (
				callback: () => void,
				options: { includeInitialState: boolean },
			) => { unsubscribe(): void }
		}
	>,
) {
	let armed = false
	const violations: string[] = []
	let events = 0
	const inspect = (phase: string, changed?: string) => {
		if (!armed) return
		for (const [name, collection] of Object.entries(collections)) {
			if (changed && name !== changed) continue
			const rows = collection.toArray
			const containsA = JSON.stringify(rows).includes('A-secret')
			const retainedCount =
				name === 'aggregate' && rows.some((row) => 'n' in row && Number(row.n) > 0)
			if (containsA || retainedCount) violations.push(`${phase}: ${name} ${JSON.stringify(rows)}`)
		}
	}
	const subscriptions = Object.entries(collections).map(([name, collection]) =>
		collection.subscribeChanges(
			() => {
				events++
				inspect(`change:${name}`, name)
			},
			{ includeInitialState: true },
		),
	)
	return {
		arm() {
			armed = true
		},
		inspect,
		assert() {
			expect(violations, `retained A frames (${events} change notifications)`).toEqual([])
		},
		close() {
			subscriptions.forEach((subscription) => subscription.unsubscribe())
		},
	}
}

// Every state × ending cell runs once; clearing is kit-side, so the SDK alternates.
for (const [s, state] of states.entries())
	for (const [e, ending] of endings.entries())
		for (const sdk of [(['simple', 'react'] as const)[(s + e) % 2]])
			test(`${sdk} leaves ${state} through ${ending} without A in any existing projection`, async () => {
				const net = nativeClient(sdk)
				const idb = new IDBFactory(),
					name = crypto.randomUUID()
				const raw =
					state === 'storage-replaced'
						? await indexedDbAdapter({ indexedDB: idb, name })
						: memoryAdapter()
				const registry = openedScopeRegistry({ adapter: raw, deployment: 'leave-invariant' })
				await registry.activate('A')
				if (state !== 'loading') await raw.write('A', key, JSON.stringify(secret))
				const confirmation = gate(),
					preparationB = gate()
				let confirmedEntered = false,
					bEntered = false
				const kit = createKit({
					client: net.client,
					adapter: state === 'storage-unavailable' ? raw : registry.adapter,
					scope: 'A',
					beforeScope: async (scope, { confirmed }) => {
						if (scope === 'B') {
							bEntered = true
							await preparationB.promise
						}
						if (
							scope === 'A' &&
							confirmed &&
							(state === 'awaiting-confirmed' || state === 'failed-open')
						) {
							confirmedEntered = true
							if (state === 'failed-open')
								throw new Error('intentional confirmed preparation failure')
							await confirmation.promise
						}
					},
				})
				const rows = kit.collection({ id: 'rows', query })
				const plain = createLiveQueryCollection((q) => q.from({ r: rows }))
				const filtered = createLiveQueryCollection((q) =>
					q.from({ r: rows }).where(({ r }) => eq(r._id, 'A-secret')),
				)
				const joined = createLiveQueryCollection((q) =>
					q
						.from({ a: rows })
						.join({ b: rows }, ({ a, b }) => eq(a._id, b._id))
						.select(({ a, b }) => ({ id: a._id, other: b._id })),
				)
				const aggregate = createLiveQueryCollection((q) =>
					q.from({ r: rows }).select(({ r }) => ({ n: count(r._id) })),
				)
				const invariant = leavingInvariant({ source: rows, plain, filtered, joined, aggregate })
				let declarationNumber = 0
				let leaving = false
				const probeSubscriptions = () => {
					expect(kit.collection({ id: 'rows', query })).toBe(rows)
					const id = `late-${declarationNumber++}`
					const declared = kit.collection({ id, query })
					expect(kit.collection({ id, query })).toBe(declared)
					const dependent = createLiveQueryCollection((q) => q.from({ row: declared }))
					expect(() => {
						const subscription = dependent.subscribeChanges(() => {})
						if (leaving) {
							expect(declared.toArray).toEqual([])
							expect(dependent.toArray).toEqual([])
						}
						subscription.unsubscribe()
					}).not.toThrow()
					void dependent.cleanup()
				}
				let unavailable: ReturnType<typeof vi.spyOn> | undefined
				let opened = false
				try {
					if (state === 'loading') {
						rows.startSyncImmediate()
						for (const dependent of [plain, filtered, joined, aggregate]) void dependent.preload()
						await tick()
					} else {
						await rows.preload()
						await Promise.all([
							plain.preload(),
							filtered.preload(),
							joined.preload(),
							aggregate.preload(),
						])
					}
					if (state === 'loading') expect(rows.utils.getState().status).toBe('loading')
					else {
						expect(rows.toArray.map((row) => row._id)).toEqual(['A-secret'])
						expect(plain.toArray.map((row) => row._id)).toEqual(['A-secret'])
						expect(filtered.toArray.map((row) => row._id)).toEqual(['A-secret'])
						expect(joined.toArray).toHaveLength(1)
						expect(aggregate.toArray.map((row) => row.n)).toEqual([1])
						expect(rows.utils.getState().status).toBe('historical')
					}
					if (!['loading', 'historical'].includes(state)) {
						net.open()
						opened = true
						await tick()
						net.client.setAuth(
							async () => 'token-A',
							() => {},
						)
						await tick()
						net.transition(net.adds().at(-1)!.queryId, 'success', secret)
						if (state === 'awaiting-confirmed' || state === 'failed-open') {
							await expect.poll(() => confirmedEntered).toBe(true)
							if (state === 'failed-open') {
								await tick()
								expect(rows.toArray).toEqual([])
								expect(rows.utils.getState().status).not.toBe('live')
								expect(rows.utils.getWriteState().canDeliver).toBe(false)
								expect(net.mutations()).toHaveLength(0)
							} else expect(rows.toArray.map((row) => row._id)).toEqual(['A-secret'])
						} else await expect.poll(() => rows.utils.getState().status).toBe('live')
					}
					if (state === 'storage-replaced') {
						await new Promise<void>((resolve, reject) => {
							const deletion = idb.deleteDatabase(name)
							deletion.onsuccess = () => resolve()
							deletion.onerror = () => reject(deletion.error)
						})
						await expect.poll(() => rows.utils.getState().status).toBe('stale')
						expect(plain.toArray.map((row) => row._id)).toEqual(['A-secret'])
						expect(rows.toArray.map((row) => row._id)).toEqual(['A-secret'])
					}
					if (state === 'peer-retired') {
						const peer = openedScopeRegistry({ adapter: raw, deployment: 'leave-invariant' })
						try {
							await peer.purgeOtherScopes({ keep: 'other' })
						} finally {
							peer.close()
						}
						await expect.poll(() => rows.toArray).toEqual([])
					}
					if (state === 'storage-unavailable') {
						unavailable = vi
							.spyOn(raw, 'pending')
							.mockRejectedValue(
								new PersistenceUnavailableError('unavailable', 'Storage unavailable'),
							)
						await expect(kit.setScope('A')).rejects.toThrow('Storage unavailable')
						expect(rows.utils.getWriteState().storageUnavailable).toBe(true)
						expect(rows.toArray.map((row) => row._id)).toEqual(['A-secret'])
						unavailable.mockRestore()
						unavailable = undefined
					}

					probeSubscriptions()
					invariant.arm()
					leaving = true
					const leave =
						ending === 'purge' ? kit.purge() : kit.setScope(ending === 'null' ? null : 'B')
					// Observe storage rejection immediately; it must not excuse retained in-memory rows.
					const settled = leave.then(
						() => undefined,
						(cause: unknown) => cause,
					)
					probeSubscriptions()
					invariant.inspect('synchronous return from leave')
					if (ending === 'held-B' && state !== 'storage-unavailable') {
						await expect.poll(() => bEntered).toBe(true)
						invariant.inspect('B preparation held')
					}
					if (!opened) {
						net.open()
						opened = true
						await tick()
					}
					const oldId = net.adds()[0]?.queryId
					// Purging before the socket opens may remove the watch before any Add is sent.
					if (oldId !== undefined) net.transition(oldId, 'success', secret)
					await tick()
					invariant.inspect('late native A transition')
					confirmation.release()
					if (ending === 'held-B') {
						// Supersede held B before releasing its callback: neither old lifetime may publish.
						const cancelledB = kit.setScope(null)
						preparationB.release()
						await cancelledB
					} else preparationB.release()
					const rejection = await settled
					if (rejection) expect(rejection).toBeInstanceOf(Error)
					if (ending === 'held-B' && state === 'storage-unavailable') {
						// Outgoing durability failure can refuse B before its preparation begins.
						// That refusal still owes synchronous privacy clearing.
						if (!bEntered) expect(String(rejection)).toContain('Storage unavailable')
					}
					await tick()
					invariant.inspect('settled leave and late preparation')
					probeSubscriptions()
					invariant.assert()
				} finally {
					unavailable?.mockRestore()
					confirmation.release()
					preparationB.release()
					invariant.close()
					await Promise.all([
						plain.cleanup(),
						filtered.cleanup(),
						joined.cleanup(),
						aggregate.cleanup(),
					])
					await kit.close().catch(() => {})
					if (!opened) net.open()
					await net.client.close()
					registry.close()
					if (state === 'storage-replaced') {
						// SAFETY: only this state constructs raw with indexedDbAdapter above.
						await (raw as Awaited<ReturnType<typeof indexedDbAdapter>>).close()
					}
				}
			}, 10_000)
