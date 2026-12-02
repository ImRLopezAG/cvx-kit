// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('liveness:rows')
const write = makeFunctionReference<'mutation', { name: string }, null>('liveness:write')
const cacheKey = JSON.stringify([
	1,
	'A',
	'collection',
	'liveness:rows',
	'rows',
	null,
	'',
	'{}',
	true,
])
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		for (const restored of [false, true])
			for (const overlay of ['none', 'mutation', 'auth'] as const)
				test(`${kind} ${sdk}: ${restored ? 'restored' : 'created'} queued write overlay=${overlay} wakes after confirmed preparation without host intervention`, async () => {
					const storage = await testStorage(kind)
					const adapter = storage.store
					await adapter.write('A', cacheKey, '[{"_id":"one","name":"saved"}]')
					const net = nativeClient(sdk)
					let confirmed = false,
						release!: () => void
					const preparation = new Promise<void>((resolve) => {
						release = resolve
					})
					const options = { id: 'rows', query, mutations: { write } }
					if (restored) {
						const oldNet = nativeClient(sdk)
						const old = createKit({ client: oldNet.client, adapter, scope: 'A' })
						const oldRows = old.collection(options)
						await oldRows.preload()
						void oldRows.mutations.write({ name: 'queued' }).catch(() => {})
						await expect.poll(() => adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
						await old.close()
						oldNet.open()
						await oldNet.client.close()
					}
					const kit = createKit({
						client: net.client,
						adapter,
						scope: 'A',
						beforeScope: async (_scope, state) => {
							if (state.confirmed) {
								confirmed = true
								await preparation
							}
						},
					})
					const rows = kit.collection(options)
					let queuedError: unknown
					let current: Promise<unknown> | undefined
					try {
						await rows.preload()
						if (!restored)
							void rows.mutations.write({ name: 'queued' }).catch((error) => {
								queuedError = error
							})
						await expect.poll(() => adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
						net.open()
						await tick()
						expect(net.mutations()).toHaveLength(0)
						net.client.setAuth(
							async () => 'initial-A-token',
							() => {},
						)
						await tick()
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
						await expect.poll(() => confirmed).toBe(true)
						expect(net.mutations()).toHaveLength(0)
						if (overlay === 'mutation')
							void net.client.mutation(write, { name: 'unrelated' }).catch(() => {})
						if (overlay === 'auth') {
							net.client.setAuth(
								async () => 'refreshed-token',
								() => {},
							)
							await tick()
						}
						release()
						if (overlay === 'auth') {
							await tick()
							await tick()
							await new Promise((resolve) => setTimeout(resolve, 50))
							net.transition(net.adds().at(-1)!.queryId, 'success', [], undefined, true)
						}
						// No flush, retry, resume or setScope: every permitting transition owns its wake.
						await expect.poll(() => rows.utils.getState().status).toBe('live')
						if (overlay === 'auth')
							expect(rows.utils.getWriteState()).toMatchObject({ online: true, held: false })
						if (overlay === 'auth' && !restored) {
							await expect.poll(() => queuedError).toMatchObject({ code: 'VIEWER_UNCONFIRMED' })
							expect(net.mutations()).toHaveLength(0)
							await expect.poll(() => adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
							current = rows.mutations.write({ name: 'current-confirmed' })
							void current.catch(() => {})
						}
						if (overlay === 'mutation') {
							await tick()
							await tick()
							expect(net.mutations()).toHaveLength(1)
							net.rejectMutation()
						}
						await expect
							.poll(() => net.mutations().length, { timeout: 1000 })
							.toBe(overlay === 'mutation' ? 2 : 1)
						net.rejectMutation()
						if (current) await expect(current).rejects.toThrow('rejected')
						await expect.poll(() => adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
						expect(net.mutations()).toHaveLength(overlay === 'mutation' ? 2 : 1)
					} finally {
						release()
						await kit.close().catch(() => {})
						await net.client.close()
						await storage.cleanup()
					}
				})
