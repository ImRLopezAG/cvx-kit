// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { makeFunctionReference } from 'convex/server'
import { expect, test, vi } from 'vite-plus/test'
import { createKit, memoryAdapter, type KitUtils, ScopeRetiredError } from '../src/sync'
import { createKit as createEagerKit } from '../src/sync/collection'
import { PersistenceUnavailableError } from '../src/sync/unavailable'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('snapshots:rows')
const snapshotKey = JSON.stringify([
	1,
	'A',
	'collection',
	'snapshots:rows',
	'rows',
	null,
	'',
	'{}',
	true,
])
const mutation = makeFunctionReference<'mutation', {}, null>('snapshots:write')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function identities(utils: KitUtils) {
	return {
		state: Object.is(utils.getState(), utils.getState()),
		writes: Object.is(utils.getWriteState(), utils.getWriteState()),
	}
}

// Snapshot identity is engine state; only the connection-state test below differs by SDK.
for (const sdk of ['simple'] as const)
	for (const [entry, create] of [
		['lazy', createKit],
		['eager', createEagerKit],
	] as const)
		for (const hook of ['none', 'sync', 'async'] as const)
			test(`${sdk} ${entry}: unchanged snapshots with ${hook} beforeScope`, async () => {
				const net = nativeClient(sdk),
					adapter = memoryAdapter()
				await adapter.write('A', snapshotKey, '[{"_id":"saved"}]')
				let during: ReturnType<typeof identities> | undefined
				const kit = create({
					client: net.client,
					scope: 'A',
					adapter,
					beforeScope:
						hook === 'none'
							? undefined
							: (_, { confirmed }) => {
									if (confirmed) during = identities(rows.utils)
									return hook === 'async' ? tick() : undefined
								},
				})
				const rows = kit.collection({ id: 'rows', query })
				try {
					expect(identities(rows.utils)).toEqual({ state: true, writes: true })
					await rows.preload()
					expect(identities(rows.utils)).toEqual({ state: true, writes: true })
					net.open()
					net.client.setAuth(
						async () => 'token-A',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
					await kit.setScope('A')
					if (hook !== 'none') expect(during).toEqual({ state: true, writes: true })
					expect(identities(rows.utils)).toEqual({ state: true, writes: true })
				} finally {
					await kit.close().catch(() => {})
					await net.client.close()
				}
			})

for (const sdk of ['simple'] as const)
	test(`${sdk}: real useSyncExternalStore during held preparation and live changes`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write('A', snapshotKey, '[{"_id":"saved"}]')
		let release!: () => void,
			preparing = false
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const kit = createKit({
			client: net.client,
			scope: 'A',
			adapter,
			beforeScope: (_, { confirmed }) => {
				if (confirmed) {
					preparing = true
					return held
				}
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		const node = document.createElement('div'),
			root = createRoot(node)
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
		let renders = 0
		function View() {
			const state = useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
			const writes = useSyncExternalStore(rows.utils.subscribeWrites, rows.utils.getWriteState)
			renders++
			return createElement('span', null, `${state.status}:${writes.canDeliver}:${writes.online}`)
		}
		try {
			await rows.preload()
			net.open()
			net.client.setAuth(
				async () => 'token-A',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await expect.poll(() => preparing).toBe(true)
			expect.soft(identities(rows.utils)).toEqual({ state: true, writes: true })
			const preparingWrites = rows.utils.getWriteState()
			expect(preparingWrites.pauseReason).toBe('preparing')
			await act(async () => {
				root.render(createElement(View))
				await tick()
			})
			expect(renders).toBeLessThan(5)
			expect(node.textContent).toContain(':false:true')
			await act(async () => {
				release()
				await kit.setScope('A')
				await tick()
			})
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			expect(rows.utils.getWriteState().pauseReason).toBe('none')
			expect(rows.utils.getWriteState()).not.toBe(preparingWrites)
			expect(node.textContent).toContain(':true:true')
			const beforeDisconnect = rows.utils.getWriteState()
			await act(async () => {
				net.disconnect()
				await tick()
			})
			expect(rows.utils.getWriteState().online).toBe(false)
			expect(rows.utils.getWriteState().pauseReason).toBe('offline')
			expect(rows.utils.getWriteState()).not.toBe(beforeDisconnect)
			expect(identities(rows.utils)).toEqual({ state: true, writes: true })
			expect(node.textContent).toContain(':false:false')
			expect(errors.mock.calls).toEqual([])
		} finally {
			release()
			await act(async () => {
				root.unmount()
				await kit.close().catch(() => {})
			})
			await net.client.close()
			errors.mockRestore()
		}
	})

for (const sdk of ['simple'] as const) {
	test(`${sdk}: lazy hydration preserves equal public state snapshots`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, scope: null })
		const rows = kit.collection({ id: 'rows', query })
		const state = rows.utils.getState(),
			writes = rows.utils.getWriteState()
		try {
			await rows.utils.flushWrites()
			expect(rows.utils.getState()).toEqual(state)
			expect(rows.utils.getState()).toBe(state)
			expect(rows.utils.getWriteState()).toEqual(writes)
			expect(rows.utils.getWriteState()).toBe(writes)
		} finally {
			net.open()
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
	test(`${sdk}: held pending writes retain snapshots across unchanged storage reads`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write('A', snapshotKey, '[{"_id":"saved"}]')
		await adapter.outbox!('A', (state) => {
			state.held = true
			state.holdCause = 'manual'
		})
		const kit = createKit({ client: net.client, scope: 'A', adapter })
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		try {
			await rows.preload()
			net.open()
			net.client.setAuth(
				async () => 'token-A',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await kit.setScope('A')
			await expect.poll(() => rows.utils.getWriteState().pauseReason).toBe('held')
			const empty = rows.utils.getWriteState()
			expect(identities(rows.utils)).toEqual({ state: true, writes: true })
			await rows.utils.flushWrites()
			expect(rows.utils.getWriteState()).toBe(empty)
			await rows.utils.resumeWrites()
			const reply = rows.mutations.write({})
			void reply.catch(() => {})
			await reply.stored
			const pending = rows.utils.getWriteState()
			expect(pending).toMatchObject({ held: false, pendingCount: 1 })
			expect(pending).not.toBe(empty)
			expect(identities(rows.utils)).toEqual({ state: true, writes: true })
			const state = rows.utils.getState()
			// A second server answer changes row contents, but no external-store state fields.
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'two' }])
			await expect.poll(() => rows.toArray[0]?._id).toBe('two')
			expect(rows.utils.getState()).toBe(state)
			await expect.poll(() => net.mutations().length).toBe(1)
			expect(identities(rows.utils)).toEqual({ state: true, writes: true })
			net.rejectMutation()
			await expect(reply).rejects.toBeDefined()
		} finally {
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
	for (const mode of ['pending-scope', 'storage-unavailable', 'storage-replaced'] as const)
		test(`${sdk}: ${mode} snapshots remain stable`, async () => {
			const net = nativeClient(sdk)
			const failure =
				mode === 'storage-replaced'
					? new ScopeRetiredError(true)
					: new PersistenceUnavailableError('unavailable', 'snapshot storage unavailable')
			const adapter = memoryAdapter(),
				pending = adapter.pending.bind(adapter)
			let failing = false
			adapter.pending = async (scope) => {
				if (failing) throw failure
				return pending(scope)
			}
			const kit = createEagerKit({
				client: net.client,
				scope: mode === 'pending-scope' ? null : 'A',
				adapter,
			})
			const rows = kit.collection({ id: 'rows', query })
			try {
				void rows.preload().catch(() => {})
				await tick()
				net.open()
				if (mode !== 'pending-scope') {
					net.client.setAuth(
						async () => 'token-A',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
					await kit.setScope('A')
					failing = true
					await expect(kit.setScope('A')).rejects.toBe(failure)
					await expect.poll(() => rows.utils.getWriteState().storageUnavailable).toBe(true)
					if (mode !== 'storage-replaced')
						expect(rows.utils.getState().persistenceError).toBe(failure)
				}
				const state = rows.utils.getState(),
					writes = rows.utils.getWriteState()
				expect(writes.pauseReason).toBe(mode === 'pending-scope' ? 'scope' : 'storage')
				expect(identities(rows.utils)).toEqual({ state: true, writes: true })
				await tick()
				expect(rows.utils.getState()).toBe(state)
				expect(rows.utils.getWriteState()).toBe(writes)
			} finally {
				failing = false
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
}

for (const sdk of ['simple', 'react'] as const)
	for (const failure of ['lost', 'first-failed'] as const)
		test(`${sdk}: first connection is confirming, ${failure} connection is offline`, async () => {
			const net = nativeClient(sdk)
			const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
			const rows = kit.collection({ id: 'rows', query })
			try {
				void rows.preload().catch(() => {})
				await tick()
				expect(rows.utils.getWriteState().online).toBe(false)
				expect(rows.utils.getWriteState().pauseReason).toBe('confirming')
				expect(identities(rows.utils)).toEqual({ state: true, writes: true })
				if (failure === 'lost') {
					net.open()
					await tick()
				}
				net.disconnect()
				await tick()
				expect(rows.utils.getWriteState().pauseReason).toBe('offline')
				if (failure === 'first-failed') await net.reconnect()
			} finally {
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
