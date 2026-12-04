// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('admission:rows')
const write = makeFunctionReference<'mutation', { marker: string }, null>('admission:write')
const pause = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function outcome(promise: Promise<unknown>) {
	const state = { value: 'pending' }
	void promise.then(
		() => {
			state.value = 'resolved'
		},
		(error: Error) => {
			state.value = error.message
		},
	)
	return state
}

// Viewer admission is decided by the kit for both SDKs alike; every case keeps one row, with the
// SDK alternating so both clients stay covered.
const other = (sdk: 'simple' | 'react') => (sdk === 'simple' ? 'react' : 'simple')
for (const sdk of ['simple'] as const) {
	test(`${sdk}: confirmed same-scope preparation replacement preserves an admitted caller`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		const seed = createKit({ client: net.client, adapter, scope: 'A' })
		void seed.collection({ id: 'seed', query }).preload()
		await pause()
		net.open()
		net.client.setAuth(
			async () => 'initial-A-token',
			() => {},
		)
		await pause()
		net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
		await pause()
		await seed.setScope(null)
		net.client.setAuth(
			async () => 'refreshed-A',
			() => {},
		)
		await pause()
		let release!: () => void,
			confirmed = false
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const kit = createKit({
			client: net.client,
			adapter,
			scope: 'A',
			beforeScope: async (_scope, state) => {
				if (state.confirmed) {
					confirmed = true
					await held
				}
			},
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		try {
			void rows.preload()
			await pause()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
			// The SDK has confirmed A synchronously; the async preparation replacement is pending.
			const reply = rows.mutations.write({ marker: 'confirmed-before-replacement' })
			const result = outcome(reply),
				stored = outcome(reply.stored)
			await expect.poll(() => confirmed).toBe(true)
			await pause()
			expect(stored.value).toBe('pending')
			expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
			expect(net.mutations()).toHaveLength(0)
			release()
			await kit.setScope('A')
			await reply.stored
			expect(stored.value).toBe('resolved')
			await pause(50)
			expect.soft(result.value).toBe('pending')
			if (!net.mutations().length) {
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
			}
			await expect.poll(() => net.mutations().length).toBe(1)
			net.rejectMutation()
			await expect.poll(() => result.value).toMatch(/rejected/)
		} finally {
			release()
			await kit.close().catch(() => {})
			await seed.close().catch(() => {})
			await net.client.close()
		}
	})
	for (const prepare of [false, true])
		for (const standalone of [false, true])
			test(`${prepare === standalone ? sdk : other(sdk)}: ${standalone ? 'standalone' : 'kit'} prepare=${prepare} refuses applied but unconfirmed B without durable admission`, async () => {
				const net = nativeClient(prepare === standalone ? sdk : other(sdk)),
					adapter = memoryAdapter()
				const initial = createKit({
					client: net.client,
					adapter,
					scope: 'A',
					beforeScope: !standalone && prepare ? async () => {} : undefined,
				})
				const a = initial.collection({ id: 'rows', query, mutations: { write } })
				void a.preload()
				await pause()
				net.open()
				net.client.setAuth(
					async () => 'initial-A-token',
					() => {},
				)
				await pause()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
				await a.utils.awaitSync()
				await initial.setScope(null)
				net.client.setAuth(
					async () => 'token-B',
					() => {},
				)
				await pause() // setAuth's token fetch has applied; no B identity transition has arrived.
				const kit = standalone ? undefined : initial
				const rows = standalone
					? kitCollection({
							id: 'rows',
							query,
							mutations: { write },
							client: net.client,
							adapter,
							scope: 'B',
							beforeScope: prepare ? async () => {} : undefined,
						})
					: a
				try {
					void rows.preload()
					if (kit) await kit.setScope('B')
					await pause()
					const result = outcome(rows.mutations.write({ marker: 'refused-before-confirmation' }))
					await pause(100)
					expect.soft(result.value).toMatch(/viewer is not confirmed/)
					expect.soft(await adapter.outbox!('B', (state) => state.entries.length)).toBe(0)
					expect.soft(net.mutations()).toHaveLength(0)
					for (let i = 0; i < 2; i++) {
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'B' }])
						await pause(50)
					}
					expect.soft(net.mutations()).toHaveLength(0)
					expect.soft(await adapter.outbox!('B', (state) => state.entries.length)).toBe(0)
				} finally {
					if (net.mutations().length) net.rejectMutation()
					await (kit ? kit.close() : rows.utils.close()).catch(() => {})
					await initial.close().catch(() => {})
					await net.client.close()
				}
			})

	for (const boundary of ['null', 'close'] as const)
		test(`${boundary === 'null' ? sdk : other(sdk)}: confirmed offline admission survives ${boundary} and reports the correct caller lifetime`, async () => {
			const net = nativeClient(boundary === 'null' ? sdk : other(sdk)),
				adapter = memoryAdapter()
			const kit = createKit({ client: net.client, adapter, scope: 'A' })
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			let reopened: ReturnType<typeof createKit> | undefined
			try {
				void rows.preload()
				await pause()
				net.open()
				net.client.setAuth(
					async () => 'initial-A-token',
					() => {},
				)
				await pause()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
				await rows.utils.awaitSync()
				net.disconnect()
				const result = outcome(rows.mutations.write({ marker: 'durable-offline' }))
				await rows.utils.flushWrites()
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
				if (boundary === 'null') await kit.setScope(null)
				else await kit.close()
				await pause()
				expect
					.soft(result.value)
					.toBe(
						boundary === 'null'
							? 'pending'
							: 'The kit is closed; this write is still stored and will be sent on the next open',
					)
				// Preservation is intentional: a lifecycle change must not erase accepted offline work.
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
				await net.reconnect()
				if (boundary === 'null') {
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
					await pause()
					await kit.setScope('A')
				} else {
					reopened = createKit({ client: net.client, adapter, scope: 'A' })
					void reopened.collection({ id: 'rows', query, mutations: { write } }).preload()
				}
				await pause()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
				await expect.poll(() => net.mutations().length).toBe(1)
				expect
					.soft(result.value)
					.toBe(
						boundary === 'null'
							? 'pending'
							: 'The kit is closed; this write is still stored and will be sent on the next open',
					)
				net.rejectMutation()
				if (boundary === 'null') await expect.poll(() => result.value).toMatch(/rejected/)
				else expect(result.value).toContain('still stored')
			} finally {
				await reopened?.close().catch(() => {})
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})

	test(`${other(sdk)}: native in-flight caller follows its native result after scope detachment`, async () => {
		const net = nativeClient(other(sdk)),
			adapter = memoryAdapter()
		const kit = createKit({ client: net.client, adapter, scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		try {
			void rows.preload()
			await pause()
			net.open()
			net.client.setAuth(
				async () => 'initial-A-token',
				() => {},
			)
			await pause()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
			await rows.utils.awaitSync()
			const result = outcome(rows.mutations.write({ marker: 'already-handed-off' }))
			await expect.poll(() => net.mutations().length).toBe(1)
			await kit.setScope(null)
			await pause()
			expect.soft(result.value).toBe('pending')
			net.rejectMutation()
			await expect.poll(() => result.value).toMatch(/rejected/)
		} finally {
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
}
