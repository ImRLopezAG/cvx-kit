// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('held:rows')
const mutation = makeFunctionReference<'mutation', { name: string }, null>('held:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
function observe(reply: Promise<unknown>) {
	type Observed = { status: string; code?: string }
	const result: Observed = { status: 'pending' }
	void reply.then(
		() => {
			result.status = 'resolved'
		},
		(error) => {
			result.status = 'rejected'
			result.code = error.code
		},
	)
	return result
}
async function fixture(sdk: 'simple' | 'react', retired = false) {
	const net = nativeClient(sdk),
		raw = memoryAdapter()
	const registry = openedScopeRegistry({ adapter: raw, deployment: 'held-admission' })
	await registry.activate('A')
	if (retired) await registry.purgeOtherScopes({ keep: 'B' })
	let release!: () => void,
		entered = false
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const kit = createKit({
		client: net.client,
		adapter: registry.adapter,
		scope: 'A',
		beforeScope: async (scope, { confirmed }) => {
			if (!confirmed) return
			entered = true
			await gate
			if (retired) await registry.activate(scope)
		},
	})
	const rows = kit.collection({
		id: 'rows',
		query,
		mutations: {
			insert: {
				mutation,
				optimistic: (args, tx) => tx.insert({ _id: tx.localId(), name: args.name }),
			},
			update: {
				mutation,
				optimistic: (args, tx) =>
					tx.update('one', (row) => {
						row.name = args.name
					}),
			},
			delete: { mutation, optimistic: (_args, tx) => tx.delete('one') },
		},
	})
	rows.startSyncImmediate()
	await tick()
	await tick()
	net.open()
	net.client.setAuth(
		async () => 'A',
		() => {},
	)
	await tick()
	net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
	await expect.poll(() => entered).toBe(true)
	return {
		net,
		raw,
		registry,
		kit,
		rows,
		release,
		async cleanup() {
			await kit.close().catch(() => {})
			await net.client.close()
			registry.close()
		},
	}
}

// SDK-independent cases alternate between SDKs; identity replacement runs on both.
for (const sdk of ['simple', 'react'] as const) {
	for (const operation of sdk === 'simple'
		? (['insert', 'delete'] as const)
		: (['update'] as const))
		test(`${sdk}: retired held ${operation} stays hidden until activated commit`, async () => {
			const f = await fixture(sdk, true)
			const derived = createLiveQueryCollection((q) => q.from({ row: f.rows }))
			const dependent = derived.subscribeChanges(() => {})
			const frames: unknown[][] = []
			const sourceSubscription = f.rows.subscribeChanges(() => {
				frames.push(f.rows.toArray)
			})
			const dependentFrames: unknown[][] = []
			const dependentSubscription = derived.subscribeChanges(() => {
				dependentFrames.push(derived.toArray)
			})
			try {
				const reply = f.rows.mutations[operation]({ name: 'predicted' })
				const main = observe(reply),
					stored = observe(reply.stored)
				for (let n = 0; n < 4; n++) await tick()
				expect.soft(f.rows.toArray).toEqual([])
				expect.soft(derived.toArray).toEqual([])
				expect.soft(frames.every((frame) => frame.length === 0)).toBe(true)
				expect.soft(dependentFrames.every((frame) => frame.length === 0)).toBe(true)
				expect(main).toEqual({ status: 'pending' })
				expect(stored.status).toBe('pending')
				expect(await f.raw.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(f.net.mutations()).toHaveLength(0)
				f.release()
				await reply.stored
				expect(await f.raw.scopeRegistry!.epoch('A')).toBeGreaterThan(0)
				const expected =
					operation === 'insert'
						? ['predicted', 'server']
						: operation === 'update'
							? ['predicted']
							: []
				await expect.poll(() => f.rows.toArray.map((row) => row.name).sort()).toEqual(expected)
				await expect.poll(() => derived.toArray.map((row) => row.name).sort()).toEqual(expected)
				expect(await f.raw.outbox!('A', (state) => state.entries.length)).toBe(1)
			} finally {
				sourceSubscription.unsubscribe()
				dependentSubscription.unsubscribe()
				dependent.unsubscribe()
				await derived.cleanup()
				await f.cleanup()
			}
		})
	for (const end of sdk === 'simple'
		? (['close', 'different-scope'] as const)
		: (['release', 'null-roundtrip'] as const))
		test(`${sdk}: held write cancels on ${end} without settling confirmed hook`, async () => {
			const f = await fixture(sdk)
			try {
				const reply = f.rows.mutations.insert({ name: 'held' })
				const main = observe(reply),
					stored = observe(reply.stored)
				await tick()
				expect(main.status).toBe('pending')
				expect(stored.status).toBe('pending')
				if (end === 'close') await f.rows.utils.close()
				else if (end === 'release') await f.rows.utils.release()
				else {
					void f.kit.setScope(end === 'different-scope' ? 'B' : null).catch(() => {})
					if (end === 'null-roundtrip') void f.kit.setScope('A').catch(() => {})
				}
				await expect
					.poll(() => [main.status, stored.status], { timeout: 500 })
					.toEqual(['rejected', 'rejected'])
				expect(main.code).toBe(
					end === 'close' || end === 'release' ? 'KIT_SCOPE_UNAVAILABLE' : 'SCOPE_RETIRED',
				)
				expect(stored.code).toBe(main.code)
				expect(await f.raw.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(f.net.mutations()).toHaveLength(0)
			} finally {
				await f.cleanup()
			}
		})
	for (const identity of ['confirmed-B'] as const)
		test(`${sdk}: engine-held ${identity} retains admission identity`, async () => {
			const f = await fixture(sdk)
			try {
				const reply = f.rows.mutations.insert({ name: 'held' })
				const main = observe(reply),
					stored = observe(reply.stored)
				{
					f.net.client.setAuth(
						async () => 'B',
						() => {},
					)
					await tick()
					f.net.transition(f.net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'B' }])
				}
				await tick()
				expect(stored.status).toBe('pending')
				expect(await f.raw.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(f.net.mutations()).toHaveLength(0)
				f.release()
				{
					await expect.poll(() => [main.status, stored.status]).toEqual(['rejected', 'rejected'])
					expect(main.code).toBe('VIEWER_UNCONFIRMED')
					expect(stored.code).toBe('VIEWER_UNCONFIRMED')
					expect(await f.raw.outbox!('A', (state) => state.entries.length)).toBe(0)
					expect(f.net.mutations()).toHaveLength(0)
				}
			} finally {
				await f.cleanup()
			}
		})
	for (const replace of sdk === 'simple' ? [false, true] : [true])
		test(`${sdk}: fresh no-token write ${replace ? 'rejects replacement B' : 'adopts first A'} before commit`, async () => {
			const net = nativeClient(sdk),
				raw = memoryAdapter()
			await raw.write(
				'A',
				JSON.stringify([1, 'A', 'collection', 'held:rows', 'rows', null, '', '{}', true]),
				'[]',
			)
			let blocked = false,
				entered = false,
				release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const adapter: typeof raw = {
				...raw,
				outbox: async (...args) => {
					if (blocked) {
						entered = true
						await gate
					}
					return raw.outbox!(...args)
				},
			}
			const kit = createKit({ client: net.client, adapter, scope: 'A' })
			const rows = kit.collection({ id: 'rows', query, mutations: { mutation } })
			try {
				await rows.preload()
				blocked = true
				const reply = rows.mutations.mutation({ name: 'fresh' })
				const main = observe(reply),
					stored = observe(reply.stored)
				await expect.poll(() => entered).toBe(true)
				net.open()
				net.client.setAuth(
					async () => 'A',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				if (replace) {
					net.client.setAuth(
						async () => 'B',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [])
				}
				expect(stored.status).toBe('pending')
				expect(net.mutations()).toHaveLength(0)
				blocked = false
				release()
				if (replace) {
					await expect.poll(() => [main.status, stored.status]).toEqual(['rejected', 'rejected'])
					expect(main.code).toBe('VIEWER_UNCONFIRMED')
					expect(stored.code).toBe('VIEWER_UNCONFIRMED')
					expect(await raw.outbox!('A', (state) => state.entries.length)).toBe(0)
					expect(net.mutations()).toHaveLength(0)
				} else {
					await reply.stored
					expect(await raw.outbox!('A', (state) => state.entries.length)).toBe(1)
				}
			} finally {
				release()
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
}
