// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('confirmation:rows')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const sdk of ['simple', 'react'] as const)
	for (const outcome of ['success', 'failure', 'scope', 'close', 'purge'] as const)
		test(`${sdk} flush joins same-scope confirmation: ${outcome}`, async () => {
			const net = nativeClient(sdk)
			let enter!: () => void, release!: () => void, reject!: (cause: Error) => void
			const entered = new Promise<void>((resolve) => {
				enter = resolve
			})
			const held = new Promise<void>((resolve, no) => {
				release = resolve
				reject = no
			})
			const kit = createKit({
				client: net.client,
				adapter: memoryAdapter(),
				scope: 'A',
				beforeScope: (scope, { confirmed }) => {
					if (scope === 'A' && confirmed) {
						enter()
						return held
					}
				},
			})
			const rows = kit.collection({ id: 'rows', query })
			try {
				rows.startSyncImmediate()
				net.open()
				await tick()
				net.client.setAuth(
					async () => 'token',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live' }])
				await entered
				expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
				expect(rows.utils.getWriteState().canDeliver).toBe(false)
				let settled = false
				const flush = rows.utils.flushWrites().finally(() => {
					settled = true
				})
				void flush.catch(() => {})
				await tick()
				expect(settled).toBe(false)
				if (outcome === 'failure') {
					reject(new Error('cleanup failed'))
					await expect(flush).rejects.toThrow('cleanup failed')
				} else if (outcome === 'scope' || outcome === 'close' || outcome === 'purge') {
					const changed =
						outcome === 'scope' ? kit.setScope('B') : outcome === 'close' ? kit.close() : kit.purge()
					await expect(flush).rejects.toThrow()
					release()
					await changed
				} else {
					release()
					await flush
					expect(rows.utils.getWriteState().canDeliver).toBe(true)
				}
			} finally {
				release()
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
