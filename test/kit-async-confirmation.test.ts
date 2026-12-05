// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('async:rows')
const key = JSON.stringify([1, 'A', 'collection', 'async:rows', 'rows', null, '', '{}', true])
const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// delay 0 settles preparation before setScope joins it; 30 ms is still pending.
// networkDelay orders the server transition before or after the token fetch.
for (const sdk of ['simple', 'react'] as const)
	for (const delay of [0, 30])
		for (const networkDelay of [0, 10])
			test(`${sdk} async beforeScope ${delay}ms / network ${networkDelay}ms joins confirmation across reloads`, async () => {
				for (let iteration = 0; iteration < 3; iteration++) {
					const net = nativeClient(sdk),
						adapter = memoryAdapter()
					await adapter.write('A', key, '[{"_id":"saved"}]')
					let entered!: () => void
					const preparing = new Promise<void>((resolve) => {
						entered = resolve
					})
					const calls: boolean[] = []
					const kit = createKit({
						client: net.client,
						adapter,
						scope: 'A',
						beforeScope: async (_scope, { confirmed }) => {
							calls.push(confirmed)
							if (confirmed) entered()
							await pause(delay)
						},
					})
					const rows = kit.collection({ id: 'rows', query })
					let opened = false
					try {
						await rows.preload()
						expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
						net.open()
						opened = true
						await pause()
						net.client.setAuth(
							async () => 'token',
							() => {},
						)
						await pause(networkDelay)
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live' }])
						await Promise.race([
							preparing,
							pause(1000).then(() => {
								throw Error('confirmation did not begin ' + JSON.stringify(calls))
							}),
						])
						const first = kit.setScope('A'),
							second = kit.setScope('A')
						void first.catch(() => {})
						void second.catch(() => {})
						expect(second).toBe(first)
						await first
						await expect.poll(() => rows.utils.getState().status).toBe('live')
						await rows.utils.awaitSync()
						expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
						expect(calls).toEqual([false, true])
					} finally {
						if (!opened) net.open()
						await kit.close().catch(() => {})
						await net.client.close()
					}
				}
			}, 30_000)
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} rejected confirmation retries from retained cache without another network response`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write('A', key, '[{"_id":"saved"}]')
		let reject!: (error: Error) => void,
			entered!: () => void,
			fail = true
		const preparing = new Promise<void>((resolve) => {
			entered = resolve
		})
		const held = new Promise<void>((_yes, no) => {
			reject = no
		})
		const kit = createKit({
			client: net.client,
			adapter,
			scope: 'A',
			beforeScope: async (_scope, { confirmed }) => {
				if (confirmed && fail) {
					entered()
					await held
				}
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		const errors: Error[] = []
		kit.subscribeScopeErrors((cause) => errors.push(cause))
		try {
			await rows.preload()
			net.open()
			await pause()
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await pause()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live' }])
			await preparing
			const pending = kit.setScope('A')
			void pending.catch(() => {})
			reject(new Error('cleanup failed'))
			await expect(pending).rejects.toThrow('cleanup failed')
			expect(errors.map((cause) => cause.message)).toEqual(['cleanup failed'])
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).not.toBe('live')
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			fail = false
			await kit.setScope('A')
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
		} finally {
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
