// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { ConvexError } from 'convex/values'
import { createKit, memoryAdapter, type KitClient, type SyncPersistence } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { nativeClient } from './fixture-sync/native-client'

const pageQuery = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('peer:rows')
const query = makeFunctionReference<'query', {}, { _id: string }[]>('peer:rows')
for (const sdk of ['simple', 'react'] as const)
	for (const { resultKind, shared } of [
		{ resultKind: 'array', shared: false },
		{ resultKind: 'object', shared: false },
		{ resultKind: 'page', shared: false },
		{ resultKind: 'array', shared: true },
	] as const) {
		test(`${sdk} ${resultKind} shared=${shared}: peer recovery requests an own answer even with a native cache keeper`, async () => {
			const first = nativeClient(sdk),
				second = nativeClient(sdk)
			const channel = createMemoryInvalidationChannel()
			const answer = (id: string) =>
				resultKind === 'page'
					? { page: [{ _id: id }], continueCursor: '', isDone: true }
					: resultKind === 'object'
						? { _id: id }
						: [{ _id: id }]
			const sharedAdapter = memoryAdapter()
			const kits = [first, second].map((net) =>
				createKit({
					client: net.client,
					adapter: shared ? sharedAdapter : memoryAdapter(),
					channel,
					scope: 'A',
				}),
			)
			const rows = kits.map((kit) =>
				resultKind === 'page'
					? kit.collection({ id: 'rows', query: pageQuery, pageSize: 2 })
					: kit.collection({ id: 'rows', query }),
			)
			let keep = () => {}
			try {
				const ready = rows.map((row) => row.preload())
				first.client.setAuth(async () => 'viewer-A')
				second.client.setAuth(async () => 'viewer-A')
				await new Promise((resolve) => setTimeout(resolve, 10))
				first.open()
				second.open()
				const input = second.adds()[0]!.args[0]!
				keep =
					'onUpdate' in second.client
						? second.client.onUpdate(makeFunctionReference<'query'>('peer:rows'), input, () => {})
						: second.client
								.watchQuery(makeFunctionReference<'query'>('peer:rows'), input)
								.onUpdate(() => {})
				first.transition(first.adds()[0]!.queryId, 'success', answer('private'))
				second.transition(second.adds()[0]!.queryId, 'success', answer('private'))
				await Promise.all(ready)
				await Promise.all(rows.map((row) => row.utils.awaitSync()))
				first.transition(first.adds()[0]!.queryId, 'failure')
				await expect
					.poll(() => rows.map((row) => row.utils.getState().status))
					.toEqual(['error', 'error'])
				first.transition(first.adds()[0]!.queryId, 'success', answer('private'))
				await rows[0]!.utils.awaitSync()
				await expect.poll(() => second.client.connectionState().isWebSocketConnected).toBe(false)
				expect(rows[1]!.toArray).toEqual([])
				expect(rows[1]!.utils.getState().status).toBe('error')
				await second.reconnect()
				expect(rows[1]!.toArray).toEqual([])
				second.transition(second.adds()[0]!.queryId, 'success', answer('own-answer'))
				await expect.poll(() => rows[1]!.toArray.map((row) => row._id)).toEqual(['own-answer'])
				await rows[1]!.utils.awaitSync()
				expect(first.client.connectionState().isWebSocketConnected).toBe(true)
			} finally {
				keep()
				await Promise.all(kits.map((kit) => kit.close()))
				await Promise.all([first.client.close(), second.client.close()])
			}
		})
	}

for (const copies of [1, 2])
	test(`custom transport: ${copies} independent sources recover`, async () => {
		const channel = createMemoryInvalidationChannel(),
			adapter = memoryAdapter()
		const callbacks: {
			success: (value: { _id: string }[]) => void
			error: (cause: Error) => void
			active: boolean
		}[] = []
		const client: KitClient = {
			onUpdate(_ref, _args, success, error) {
				// SAFETY: this controlled transport emits only this test's declared row result.
				const record = {
					success: success as (value: { _id: string }[]) => void,
					error: error!,
					active: true,
				}
				callbacks.push(record)
				const stop = () => {
					record.active = false
				}
				return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
			},
		}
		const kit = createKit({ client, adapter, channel, scope: 'A' })
		const sources = Array.from({ length: copies }, (_, i) =>
			kit.collection({ id: 'rows' + i, query }),
		)
		const rows = sources[0]!
		try {
			for (const source of sources) void source.preload()
			await expect.poll(() => callbacks.length).toBe(copies)
			for (const callback of callbacks) callback.success([{ _id: 'old' }])
			await rows.utils.awaitSync()
			callbacks[0]!.error(new ConvexError({ code: 'DENIED', message: 'Access refused' }))
			await expect(rows.utils.awaitSync()).rejects.toThrow('Access refused')
			const identity = 'refusal:' + JSON.stringify(['A', 'peer:rows', {}])
			channel.publish({ scope: 'B', origin: 'peer', kind: 'recover', identity })
			expect(callbacks).toHaveLength(copies)
			channel.publish({ scope: 'A', origin: 'peer', kind: 'recover', identity })
			expect(callbacks).toHaveLength(copies * 2)
			expect(callbacks[0]!.active).toBe(false)
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).toBe('error')
			await expect(rows.utils.awaitSync()).rejects.toThrow('Access refused')
			expect(await adapter.pending('A')).toContain(identity)
			for (const callback of callbacks.slice(copies)) callback.success([{ _id: 'own' }])
			await rows.utils.awaitSync()
			for (const source of sources) {
				await source.utils.awaitSync()
				expect(source.toArray.map((row) => row._id)).toEqual(['own'])
			}
		} finally {
			await kit.close()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	for (const superseded of [false, true])
		test(`${sdk}: durable retry preserves recovery notification, superseded=${superseded}`, async () => {
			const net = nativeClient(sdk),
				storage = memoryAdapter(),
				channel = createMemoryInvalidationChannel()
			let failAck = false
			const injectFailure = (driver: SyncPersistence): SyncPersistence => ({
				...driver,
				withScopeEpoch: (scope, epoch) => injectFailure(driver.withScopeEpoch!(scope, epoch)),
				async unmark(...args: Parameters<typeof storage.unmark>) {
					if (failAck && args[1]?.startsWith('refusal:')) {
						throw new Error('ack failed')
					}
					return driver.unmark(...args)
				},
			})
			const adapter = injectFailure(storage)
			const messages: string[] = []
			const off = channel.subscribe((message) => {
				if (message.kind === 'recover') messages.push(message.identity)
			})
			const kit = createKit({ client: net.client, adapter, channel, scope: 'A', auth: false })
			const rows = kit.collection({ id: 'rows', query })
			try {
				const ready = rows.preload()
				net.open()
				const id = net.adds()[0]!.queryId
				net.transition(id, 'success', [{ _id: 'row' }])
				await ready
				await rows.utils.awaitSync()
				net.transition(id, 'failure')
				await expect.poll(() => rows.utils.getState().status).toBe('error')
				failAck = true
				net.transition(id, 'success', [{ _id: 'row' }])
				await expect
					.poll(() => rows.utils.getState().persistenceError)
					.toMatchObject({ message: 'ack failed' })
				expect(messages).toEqual([])
				if (superseded) {
					net.transition(id, 'failure')
					await expect.poll(() => rows.utils.getState().status).toBe('error')
				}
				failAck = false
				await rows.utils.retryPersistence()
				expect(messages).toHaveLength(superseded ? 0 : 1)
			} finally {
				off()
				await kit.close()
				await net.client.close()
			}
		})
