// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { IDBFactory } from 'fake-indexeddb'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, openedScopeRegistry, ScopeRetiredError, type KitClient } from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'

function completed<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})
}
const query = makeFunctionReference<'query', {}, { _id: string }[]>('recovery:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('recovery:write')
for (const mode of ['upgrade', 'delete'] as const)
	for (const serverLedger of [false, true])
		for (const preparation of [false, true])
			test(`${mode}: same registry kit recovers after failed retries (${serverLedger ? 'ledger' : 'fallback'}, ${preparation ? 'beforeScope' : 'explicit activation'})`, async () => {
				const indexedDB = new IDBFactory(),
					name = crypto.randomUUID()
				const raw = await indexedDbAdapter({ indexedDB, name })
				const registry = openedScopeRegistry({ adapter: raw, deployment: 'test' })
				await registry.activate('A')
				let repair = false,
					calls = 0,
					repairedPreparations = 0
				const client: KitClient = {
					onUpdate(_ref, _args, receive) {
						queueMicrotask(() => receive([{ _id: 'live' }]))
						const stop = () => {}
						return Object.assign(stop, {
							unsubscribe: stop,
							getCurrentValue: () => [{ _id: 'live' }],
						})
					},
					// SAFETY: the only declared mutation returns null.
					mutation: (async () => {
						calls++
						return null
					}) as NonNullable<KitClient['mutation']>,
				}
				const kit = createKit({
					client,
					adapter: registry.adapter,
					scope: 'A',
					serverLedger,
					beforeScope: preparation
						? async (scope, { confirmed }) => {
								if (!repair) return
								expect(confirmed).toBe(true)
								repairedPreparations++
								expect(await registry.purgeOtherScopes({ keep: scope })).toEqual({
									purged: [],
									superseded: [],
								})
								await registry.activate(scope)
							}
						: undefined,
				})
				const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
				const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
				const dependent = derived.subscribeChanges(() => {})
				let upgraded: IDBDatabase | undefined
				try {
					await rows.preload()
					await derived.preload()
					await rows.utils.awaitSync()
					// Capture a real obsolete session binding through its storage capability.
					const old = raw.withScopeEpoch!('A', await raw.scopeRegistry!.epoch('A'))
					if (mode === 'upgrade') {
						const request = indexedDB.open(name, 4)
						request.onupgradeneeded = () => request.result.createObjectStore('future')
						upgraded = await completed(request)
					} else await completed(indexedDB.deleteDatabase(name))
					await expect(kit.setScope('A')).rejects.toBeInstanceOf(ScopeRetiredError)
					await expect(kit.setScope('A')).rejects.toBeInstanceOf(ScopeRetiredError)
					await expect(rows.utils.retryPersistence()).rejects.toThrow()
					expect(rows.utils.getState().status).toBe('stale')
					expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
					expect(derived.toArray.map((row) => row._id)).toEqual(['live'])
					expect(rows.utils.getWriteState().storageUnavailable).toBe(true)
					if (preparation) repair = true
					else await registry.activate('A')
					await kit.setScope('A')
					await rows.utils.awaitSync()
					expect(rows.utils.getState().status).toBe('live')
					expect(rows.utils.getWriteState().storageUnavailable).toBe(false)
					expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
					expect(derived.toArray.map((row) => row._id)).toEqual(['live'])
					await expect(rows.mutations.write({})).resolves.toBe(null)
					expect(calls).toBe(1)
					expect(repairedPreparations).toBe(preparation ? 1 : 0)
					await expect(old.write('A', 'late', 'obsolete')).rejects.toBeInstanceOf(ScopeRetiredError)
					expect(await raw.read('A', 'late')).toBeUndefined()
				} finally {
					dependent.unsubscribe()
					await derived.cleanup()
					await kit.close().catch(() => {})
					registry.close()
					upgraded?.close()
					await raw.close()
				}
			})
