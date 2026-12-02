// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>(
	'fresh-admission:rows',
)
const mutation = makeFunctionReference<'mutation', { name: string }, null>('fresh-admission:write')
const cacheKey = JSON.stringify([
	1,
	'A',
	'collection',
	'fresh-admission:rows',
	'rows',
	null,
	'',
	'{}',
	true,
])
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
type CallerState = { status: 'pending' | 'success' | 'error'; error?: Error & { code?: string } }
function observe(promise: Promise<unknown>) {
	const state: CallerState = {
		status: 'pending',
	}
	void promise.then(
		() => {
			state.status = 'success'
		},
		(error: Error & { code?: string }) => {
			state.status = 'error'
			state.error = error
		},
	)
	return state
}

for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const sdk of ['simple', 'react'] as const)
			test(`${sdk} ${kind} ledger=${serverLedger}: fresh preview admits prediction durably and waits for confirmed preparation`, async () => {
				const fixture = await testStorage(kind),
					net = nativeClient(sdk)
				await fixture.store.write('A', cacheKey, '[{"_id":"one","name":"saved"}]')
				let preparing = false,
					release!: () => void
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				const kit = createKit({
					client: net.client,
					adapter: fixture.store,
					scope: 'A',
					serverLedger,
					beforeScope: async (_scope, { confirmed }) => {
						if (confirmed) {
							preparing = true
							await gate
						}
					},
				})
				const rows = kit.collection({
					id: 'rows',
					query,
					mutations: {
						rename: {
							mutation,
							optimistic: (args, tx) =>
								tx.update('one', (row) => {
									row.name = args.name
								}),
						},
					},
				})
				try {
					await rows.preload()
					expect(rows.utils.getState().status).toBe('historical')
					const caller = observe(rows.mutations.rename({ name: 'queued' }))
					await rows.utils.flushWrites()
					await tick()
					const entries = await fixture.store.outbox!('A', (state) => state.entries)
					expect.soft(caller.status).toBe('pending')
					expect.soft(entries).toHaveLength(1)
					expect.soft(rows.toArray.map((row) => row.name)).toEqual(['queued'])
					expect.soft(rows.utils.getWriteState()).toMatchObject({ online: false, pendingCount: 1 })
					await rows.utils.resumeWrites()
					if (entries[0]) await rows.utils.retryWrite(entries[0].id)
					expect(net.mutations()).toHaveLength(0)
					net.open()
					await tick()
					await rows.utils.flushWrites()
					await rows.utils.resumeWrites()
					if (entries[0]) await rows.utils.retryWrite(entries[0].id)
					expect(net.mutations()).toHaveLength(0)
					net.client.setAuth(
						async () => 'initial-A-token',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
					await expect.poll(() => preparing).toBe(true)
					await tick()
					await expect(rows.utils.flushWrites()).rejects.toThrow('switching')
					await expect(rows.utils.resumeWrites()).rejects.toThrow('switching')
					if (entries[0])
						await expect(rows.utils.retryWrite(entries[0].id)).rejects.toThrow('switching')
					expect(net.mutations()).toHaveLength(0)
					expect(caller.status).toBe('pending')
					release()
					await kit.setScope('A')
					await expect.poll(() => net.mutations().length).toBe(1)
					net.rejectMutation()
					await expect.poll(() => caller.status).toBe('error')
					expect(caller.error?.message).toMatch(/rejected/)
					await rows.utils.flushWrites()
					expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
					expect(net.mutations()).toHaveLength(1)
				} finally {
					release()
					await kit.close().catch(() => {})
					await net.client.close()
					await fixture.cleanup()
				}
			})

for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const sdk of ['simple', 'react'] as const)
			for (const ending of ['host-null', 'server-refused', 'close', 'purge'] as const)
				test(`${sdk} ${kind} ledger=${serverLedger}: preconfirmed caller survives ${ending} according to durable lifetime`, async () => {
					const fixture = await testStorage(kind),
						net = nativeClient(sdk)
					await fixture.store.write('A', cacheKey, '[{"_id":"one","name":"saved"}]')
					const kit = createKit({
						client: net.client,
						adapter: fixture.store,
						scope: 'A',
						serverLedger,
						beforeScope: async () => {},
					})
					const rows = kit.collection({
						id: 'rows',
						query,
						mutations: {
							rename: {
								mutation,
								optimistic: (args, tx) =>
									tx.update('one', (row) => {
										row.name = args.name
									}),
							},
						},
					})
					let opened = false
					try {
						await rows.preload()
						const caller = observe(rows.mutations.rename({ name: 'queued' }))
						await rows.utils.flushWrites()
						expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
						expect(caller.status).toBe('pending')
						if (ending === 'close') {
							await kit.close()
							expect(caller).toMatchObject({
								status: 'error',
								error: { code: 'WRITE_STORED_ON_CLOSE' },
							})
							expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
						} else if (ending === 'purge') {
							await kit.purge()
							expect(caller).toMatchObject({ status: 'error', error: { code: 'WRITES_PURGED' } })
							expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
						} else {
							if (ending === 'server-refused') {
								net.open()
								opened = true
								await tick()
								net.client.setAuth(
									async () => 'refused-A-token',
									() => {},
								)
								await tick()
								net.transition(net.adds().at(-1)!.queryId, 'failure', [], {
									code: 'UNAUTHENTICATED',
								})
								await expect.poll(() => rows.size).toBe(0)
								await tick()
								expect(net.mutations()).toHaveLength(0)
							}
							await kit.setScope(null)
							expect(rows.toArray).toEqual([])
							expect(caller.status).toBe('pending')
							expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
							if (!opened) {
								net.open()
								opened = true
							}
							await tick()
							expect(net.mutations()).toHaveLength(0)
							net.client.setAuth(
								async () => 'confirmed-A-token',
								() => {},
							)
							await tick()
							await kit.setScope('A')
							await tick()
							expect(net.mutations()).toHaveLength(0)
							net.transition(net.adds().at(-1)!.queryId, 'success', [
								{ _id: 'one', name: 'server' },
							])
							let current = caller
							if (ending === 'server-refused') {
								await expect.poll(() => caller.status).toBe('error')
								expect(caller.error).toMatchObject({ code: 'VIEWER_UNCONFIRMED' })
								expect(net.mutations()).toHaveLength(0)
								await expect
									.poll(() => fixture.store.outbox!('A', (state) => state.entries.length))
									.toBe(0)
								await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
								current = observe(rows.mutations.rename({ name: 'current-confirmed' }))
							}
							await expect.poll(() => net.mutations().length).toBe(1)
							net.rejectMutation()
							await expect.poll(() => current.status).toBe('error')
							expect(current.error?.message).toMatch(/rejected/)
							await rows.utils.flushWrites()
							expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
							expect(net.mutations()).toHaveLength(1)
						}
						if (!opened) {
							net.open()
							opened = true
						}
						await tick()
						if (ending === 'close' || ending === 'purge') expect(net.mutations()).toHaveLength(0)
					} finally {
						await kit.close().catch(() => {})
						if (!opened) net.open()
						await net.client.close()
						await fixture.cleanup()
					}
				})

for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const sdk of ['simple', 'react'] as const)
			for (const denied of ['null', 'failed-open', 'connected-unconfirmed'] as const)
				test(`${sdk} ${kind} ledger=${serverLedger}: ${denied} remains outside fresh admission`, async () => {
					const fixture = await testStorage(kind),
						net = nativeClient(sdk)
					const kit = createKit({
						client: net.client,
						adapter: fixture.store,
						scope: denied === 'connected-unconfirmed' ? 'A' : null,
						serverLedger,
						beforeScope:
							denied === 'failed-open'
								? () => {
										throw new Error('preparation refused')
									}
								: undefined,
					})
					const rows = kit.collection({ id: 'rows', query, mutations: { rename: mutation } })
					let opened = false
					try {
						const loading = rows.preload()
						if (denied === 'connected-unconfirmed') {
							await tick()
							net.open()
							opened = true
							await expect.poll(() => net.adds().length).toBeGreaterThan(0)
							net.client.setAuth(
								async () => 'initial-A-token',
								() => {},
							)
							await tick()
							net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'A' }])
							await loading
							await rows.utils.awaitSync()
							await kit.setScope(null)
							net.client.setAuth(
								async () => 'applied-B-token',
								() => {},
							)
							await tick()
							await kit.setScope('B')
						} else {
							void loading.catch(() => {})
							await tick()
							if (denied === 'failed-open')
								await expect(kit.setScope('A')).rejects.toThrow('preparation refused')
						}
						const caller = observe(rows.mutations.rename({ name: 'must-not-store' }))
						await expect.poll(() => caller.status, { timeout: 300 }).toBe('error')
						expect(caller.error?.message).toMatch(
							denied === 'failed-open'
								? /switching|preparation refused/
								: /viewer is not confirmed/,
						)
						expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
						expect(await fixture.store.outbox!('B', (state) => state.entries.length)).toBe(0)
						expect(net.mutations()).toHaveLength(0)
					} finally {
						await kit.close().catch(() => {})
						if (!opened) net.open()
						await net.client.close()
						await fixture.cleanup()
					}
				})

for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const sdk of ['simple', 'react'] as const)
			test(`${sdk} ${kind} ledger=${serverLedger}: peer requires its own evidence and confirmed preparation`, async () => {
				const fixture = await testStorage(kind)
				await fixture.store.write('A', cacheKey, '[{"_id":"one","name":"saved"}]')
				const origin = nativeClient(sdk),
					peer = nativeClient(sdk)
				let preparing = false,
					release!: () => void
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				const first = createKit({
					client: origin.client,
					adapter: fixture.store,
					scope: 'A',
					serverLedger,
				})
				const second = createKit({
					client: peer.client,
					adapter: fixture.store,
					scope: 'A',
					serverLedger,
					beforeScope: async (_scope, { confirmed }) => {
						if (confirmed) {
							preparing = true
							await gate
						}
					},
				})
				const rows = first.collection({ id: 'rows', query, mutations: { rename: mutation } })
				const other = second.collection({ id: 'rows', query, mutations: { rename: mutation } })
				try {
					await rows.preload()
					const caller = observe(rows.mutations.rename({ name: 'queued' }))
					await rows.utils.flushWrites()
					await other.preload()
					await other.utils.flushWrites()
					await other.utils.resumeWrites()
					const entries = await fixture.store.outbox!('A', (state) => state.entries)
					await other.utils.retryWrite(entries[0].id)
					peer.open()
					await tick()
					await other.utils.flushWrites()
					expect(origin.mutations()).toHaveLength(0)
					expect(peer.mutations()).toHaveLength(0)
					expect(caller.status).toBe('pending')
					peer.client.setAuth(
						async () => 'initial-A-token',
						() => {},
					)
					await tick()
					peer.transition(peer.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
					await expect.poll(() => preparing).toBe(true)
					await expect(other.utils.flushWrites()).rejects.toThrow('switching')
					expect(peer.mutations()).toHaveLength(0)
					release()
					await second.setScope('A')
					await expect.poll(() => peer.mutations().length).toBe(1)
					peer.rejectMutation()
					await other.utils.flushWrites()
					expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
					expect(peer.mutations()).toHaveLength(1)
					expect(origin.mutations()).toHaveLength(0)
				} finally {
					release()
					await first.close().catch(() => {})
					await second.close().catch(() => {})
					origin.open()
					await origin.client.close()
					await peer.client.close()
					await fixture.cleanup()
				}
			})
