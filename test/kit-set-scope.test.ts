// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createLiveQueryCollection } from '@tanstack/db'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { testKit } from '../src/sync/testing'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('scope:rows')
const write = makeFunctionReference<'mutation', {}, null>('scope:write')

test('module collections and dependent live queries survive source scope swaps', async () => {
	const kit = testKit({
		scope: null,
		queries: { rows: query },
		results: { rows: [{ _id: 'a' }] },
		mutations: { write },
		handlers: { write: null },
	})
	const rows = kit.collection({ id: 'rows', query, mutations: { write } })
	const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
	const events: string[][] = []
	const sub = derived.subscribeChanges(() => events.push(derived.toArray.map((r) => r._id)))
	await derived.preload()
	await expect(rows.mutations.write()).rejects.toThrow('viewer is not confirmed')
	try {
		await kit.setScope('a')
		await rows.utils.awaitSync()
		expect(kit.collection({ id: 'rows', query, mutations: { write } })).toBe(rows)
		expect(derived.toArray.map((r) => r._id)).toEqual(['a'])
		await kit.setScope(null)
		expect(rows.toArray).toEqual([])
		expect(derived.toArray).toEqual([])
		await kit.setQuery('rows', [{ _id: 'b' }])
		await kit.setScope('b')
		await rows.utils.awaitSync()
		expect(derived.toArray.map((r) => r._id)).toEqual(['b'])
		expect(events).toContainEqual(['b'])
		await rows.mutations.write()
	} finally {
		sub.unsubscribe()
		await derived.cleanup()
		await kit.close()
	}
})

test('a later scope replaces an unanswered reload and rejects writes during switching', async () => {
	const kit = testKit({
		scope: 'a',
		queries: { rows: query },
		results: { rows: [{ _id: 'a' }] },
		mutations: { write },
		handlers: { write: null },
	})
	const rows = kit.collection({ id: 'rows', query, mutations: { write } })
	const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
	const dependent = derived.subscribeChanges(() => {})
	await rows.preload()
	await kit.setQuery('rows', testKit.loading)
	await kit.setScope('b')
	const pending = kit.setScope('a')
	expect(rows.toArray).toEqual([])
	expect(derived.toArray).toEqual([])
	await expect(rows.mutations.write()).rejects.toThrow('switching scope')
	await pending
	await kit.setQuery('rows', [{ _id: 'a-again' }])
	try {
		await rows.utils.awaitSync()
		expect(rows.toArray.map((r) => r._id)).toEqual(['a-again'])
		expect(derived.toArray.map((r) => r._id)).toEqual(['a-again'])
	} finally {
		dependent.unsubscribe()
		await derived.cleanup()
		await kit.close()
	}
})

test('rapid superseded scopes do not subscribe', async () => {
	const kit = testKit({ scope: 'a', queries: { rows: query }, results: { rows: [{ _id: 'a' }] } })
	const rows = kit.collection({ id: 'rows', query })
	const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
	const dependent = derived.subscribeChanges(() => {})
	await rows.preload()
	try {
		await Promise.all([kit.setScope('b'), kit.setScope('a')])
		await rows.utils.awaitSync()
		expect(rows.toArray.map((r) => r._id)).toEqual(['a'])
		expect(derived.toArray.map((r) => r._id)).toEqual(['a'])
	} finally {
		dependent.unsubscribe()
		await derived.cleanup()
		await kit.close()
	}
})

// The wire uses the real SDK's identity/query state; only the socket is inert.
import { vi } from 'vite-plus/test'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const savedKey = (scope: string) =>
	JSON.stringify([1, scope, 'collection', 'scope:rows', 'rows', null, '', '{}', true])
// The kit drives storage through the shared adapter contract (proved per adapter in test/sync-*);
// each matrix keeps both SDKs or both arms once and spreads the adapters across them.
for (const [sdk, kinds] of [
	['simple', ['indexeddb']],
	['react', ['node']],
] as const) {
	test.each(kinds)(
		`${sdk} %s module scope rotation preserves queues without cross-viewer delivery`,
		async (kind) => {
			const fixture = await testStorage(kind)
			const net = nativeClient(sdk)
			const kit = createKit({ client: net.client, adapter: fixture.store, scope: null })
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
			const frames: string[][] = []
			const sub = derived.subscribeChanges(() => frames.push(derived.toArray.map((r) => r._id)))
			const originalWrite = rows.mutations.write
			try {
				const initial = derived.preload()
				net.open()
				net.client.setAuth(
					async () => 'a-token',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
				await initial
				await kit.setScope('a')
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
				await rows.utils.awaitSync()
				expect(await fixture.store.read('a', savedKey('a'))).toBe('[{"_id":"a"}]')
				net.disconnect()
				const queued = originalWrite()
				let queuedError: unknown
				void queued.catch((error) => {
					queuedError = error
				})
				let settled = false
				void queued.then(
					() => {
						settled = true
					},
					() => {
						settled = true
					},
				)
				await queued.stored
				await rows.utils.flushWrites()
				expect(await fixture.store.outbox!('a', (s) => s.entries.length)).toBe(1)
				const pending = kit.setScope(null)
				expect(rows.toArray).toEqual([])
				expect(derived.toArray).toEqual([])
				await expect(originalWrite()).rejects.toThrow('switching scope')
				await pending
				expect(settled).toBe(false)
				const disk = vi.spyOn(fixture.store, 'pending')
				net.client.setAuth(
					async () => 'b-token',
					() => {},
				)
				await tick()
				await net.reconnect()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'b' }])
				await tick()
				expect(disk).not.toHaveBeenCalled()
				disk.mockRestore()
				const bFrames: string[][] = []
				const off = rows.subscribeChanges(() => bFrames.push(rows.toArray.map((r) => r._id)))
				await kit.setScope('b')
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'b' }])
				await rows.utils.awaitSync()
				expect(rows.toArray.map((r) => r._id)).toEqual(['b'])
				expect(derived.toArray.map((r) => r._id)).toEqual(['b'])
				expect(bFrames.flat()).not.toContain('a')
				off.unsubscribe()
				expect(await fixture.store.read('b', savedKey('b'))).toBe('[{"_id":"b"}]')
				expect(await fixture.store.read('a', savedKey('a'))).toBe('[{"_id":"a"}]')
				expect(net.mutations()).toHaveLength(0)
				expect(await fixture.store.outbox!('a', (s) => s.entries.length)).toBe(1)
				await kit.setScope(null)
				net.client.setAuth(
					async () => 'a-returned-token',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a-returned' }])
				await tick()
				await kit.setScope('a')
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
				await rows.utils.awaitSync()
				await expect.poll(() => net.mutations().length).toBe(1)
				expect(settled).toBe(false)
				expect(queuedError).toBeUndefined()
				net.resolveMutation()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
				await queued
				expect(settled).toBe(true)
				await expect.poll(() => fixture.store.outbox!('a', (state) => state.entries.length)).toBe(0)
				const current = originalWrite()
				void current.catch(() => {})
				await expect.poll(() => net.mutations().length).toBe(2)
				net.rejectMutation()
				await expect(current).rejects.toThrow('rejected')
				await rows.utils.flushWrites()
				expect(kit.collection({ id: 'rows', query, mutations: { write } })).toBe(rows)
				expect(frames).toContainEqual(['b'])
			} finally {
				sub.unsubscribe()
				await derived.cleanup()
				await kit.close()
				await net.client.close()
				await fixture.cleanup()
			}
		},
	)
}

test.each(['indexeddb'] as const)(
	'%s supersession during a slow restore never opens the superseded scope',
	async (kind) => {
		const fixture = await testStorage(kind)
		let finish!: () => void
		let entered!: () => void
		const began = new Promise<void>((resolve) => {
			entered = resolve
		})
		const held = new Promise<void>((resolve) => {
			finish = resolve
		})
		await fixture.store.write('a', savedKey('a'), '[{"_id":"saved-a"}]')
		const read = fixture.store.read.bind(fixture.store)
		vi.spyOn(fixture.store, 'read').mockImplementation(async (scope, key) => {
			if (scope === 'a') {
				entered()
				await held
			}
			return read(scope, key)
		})
		const opened = vi.spyOn(fixture.store, 'pending')
		const kit = createKit({
			client: {
				onUpdate() {
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
			},
			adapter: fixture.store,
			scope: 'a',
		})
		const rows = kit.collection({ id: 'rows', query })
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		void rows.preload().catch(() => {})
		await began
		const b = kit.setScope('b')
		const a = kit.setScope('a')
		finish()
		try {
			await Promise.all([b, a])
			await expect.poll(() => rows.toArray.map((r) => r._id)).toEqual(['saved-a'])
			await expect.poll(() => derived.toArray.map((r) => r._id)).toEqual(['saved-a'])
			expect(opened.mock.calls.map(([scope]) => scope)).not.toContain('b')
			expect(rows.utils.getState().status).toBe('historical')
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			await fixture.cleanup()
		}
	},
)

test('release then reacquire remains switchable', async () => {
	const kit = testKit({ scope: 'a', queries: { rows: query }, results: { rows: [{ _id: 'a' }] } })
	const old = kit.collection({ id: 'rows', query })
	await old.preload()
	await old.utils.release()
	const next = kit.collection({ id: 'rows', query })
	const derived = createLiveQueryCollection((q) => q.from({ row: next }))
	const dependent = derived.subscribeChanges(() => {})
	await next.preload()
	try {
		await kit.setScope('b')
		await kit.setQuery('rows', [{ _id: 'b' }])
		await next.utils.awaitSync()
		expect(next.toArray.map((r) => r._id)).toEqual(['b'])
		expect(derived.toArray.map((r) => r._id)).toEqual(['b'])
	} finally {
		dependent.unsubscribe()
		await derived.cleanup()
		await kit.close()
	}
})

for (const [failTeardown, kinds] of [
	[false, ['memory']],
	[true, ['expo']],
] as const)
	test.each(kinds)(
		`%s switching hides old write arguments through ${failTeardown ? 'failed' : 'slow'} teardown`,
		async (kind) => {
			const fixture = await testStorage(kind)
			await fixture.store.outbox!('a', (state) => {
				state.failed.push({
					id: 'failed',
					name: 'scope:write',
					args: '{"secret":"failed-a"}',
					message: 'rejected',
					createdAt: Date.now(),
				})
			})
			const privateWrite = makeFunctionReference<'mutation', { secret: string }, null>(
				'scope:write',
			)
			const kit = createKit({
				scope: 'a',
				adapter: fixture.store,
				client: {
					onUpdate(_query, _args, yes) {
						queueMicrotask(() => yes([{ _id: 'row' }]))
						const off = () => {}
						return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
					},
					connectionState: () => ({ isWebSocketConnected: false }),
					// SAFETY: only the declared null-returning mutation is installed; offline prevents handoff.
					mutation: async (ref) => null as FunctionReturnType<typeof ref>,
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write: privateWrite } })
			await rows.utils.awaitSync()
			expect(rows.utils.getWriteState().failed).toHaveLength(1)
			let release!: () => void
			let entered!: () => void
			const began = new Promise<void>((resolve) => {
				entered = resolve
			})
			const held = new Promise<void>((resolve) => {
				release = resolve
			})
			const original = fixture.store.outbox!.bind(fixture.store)
			const spy = vi
				.spyOn(fixture.store, 'outbox')
				.mockImplementation(async (scope, change, select) => {
					if (scope === 'a') {
						entered()
						await held
						if (failTeardown) throw new Error('disk failed')
					}
					return original(scope, change, select)
				})
			const pending = rows.mutations.write({ secret: 'pending-a' })
			void pending.catch(() => {})
			await began
			const snapshots: ReturnType<typeof rows.utils.getWriteState>[] = []
			const off = rows.utils.subscribeWrites(() => snapshots.push(rows.utils.getWriteState()))
			const switching = kit.setScope('b')
			void switching.catch(() => {})
			try {
				expect(rows.utils.getWriteState().pending).toEqual([])
				expect(rows.utils.getWriteState().failed).toEqual([])
				expect(snapshots.length).toBeGreaterThan(0)
				for (const snapshot of snapshots) {
					expect(snapshot.pending).toEqual([])
					expect(snapshot.failed).toEqual([])
				}
				expect(rows.utils.getWriteState()).toBe(rows.utils.getWriteState())
				release()
				if (failTeardown) {
					await expect(switching).rejects.toThrow('disk failed')
					expect(rows.utils.getWriteState().pending).toEqual([])
					expect(rows.utils.getWriteState().failed).toEqual([])
				} else {
					await switching
					await rows.utils.awaitSync()
					const before = snapshots.length
					const b = rows.mutations.write({ secret: 'pending-b' })
					void b.catch(() => {})
					await rows.utils.flushWrites()
					expect(snapshots.length).toBeGreaterThan(before)
					expect(rows.utils.getWriteState().pending.map((w) => w.args)).toEqual([
						{ secret: 'pending-b' },
					])
					spy.mockRestore()
					expect(await fixture.store.outbox!('a', (state) => state.entries.length)).toBe(1)
					expect(await fixture.store.outbox!('a', (state) => state.failed.length)).toBe(1)
				}
			} finally {
				release()
				off()
				spy.mockRestore()
				await switching.catch(() => {})
				await kit.close().catch(() => {})
				await fixture.cleanup()
			}
		},
	)

for (const [retryScope, kinds] of [
	['b', ['node']],
	['c', ['memory']],
] as const)
	test.each(kinds)(
		`%s failed scope switch recovers into ${retryScope} without moving old work`,
		async (kind) => {
			const fixture = await testStorage(kind)
			const kit = createKit({
				scope: 'a',
				adapter: fixture.store,
				client: {
					onUpdate(_query, _args, yes) {
						queueMicrotask(() => yes([{ _id: 'a' }]))
						const off = () => {}
						return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
					},
					connectionState: () => ({ isWebSocketConnected: false }),
					// SAFETY: only the declared null-returning mutation is used; offline prevents handoff.
					mutation: async (ref) => null as FunctionReturnType<typeof ref>,
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
			const dependent = derived.subscribeChanges(() => {})
			await rows.utils.awaitSync()
			void rows.mutations.write().catch(() => {})
			await rows.utils.flushWrites()
			expect(await fixture.store.outbox!('a', (s) => s.entries.length)).toBe(1)
			const disk = vi
				.spyOn(fixture.store, 'outbox')
				.mockRejectedValue(new Error('temporary disk failure'))
			void rows.mutations.write().catch(() => {})
			await tick()
			try {
				await expect(kit.setScope('b')).rejects.toThrow('temporary disk failure')
				expect(rows.toArray).toEqual([])
				expect(derived.toArray).toEqual([])
				await expect(rows.mutations.write()).rejects.toThrow('switching scope')
				disk.mockRestore()
				await kit.setScope(retryScope)
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
				expect(derived.toArray.map((row) => row._id)).toEqual(['a'])
				expect(await fixture.store.outbox!(retryScope, (s) => s.entries.length)).toBe(0)
				await kit.setScope('a')
				await rows.utils.awaitSync()
				expect(await fixture.store.outbox!('a', (s) => s.entries.length)).toBe(1)
			} finally {
				disk.mockRestore()
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close().catch(() => {})
				await fixture.cleanup()
			}
		},
	)
