// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('preparing:rows')
const mutation = makeFunctionReference<'mutation', { name: string }, null>('preparing:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
type ObservedReply = { status: string; code?: string }
function observe(reply: Promise<unknown>) {
	const result: ObservedReply = { status: 'pending' }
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
// Identity evidence comes from SDK auth state, so identity cases run on both SDKs;
// SDK-independent cases run once, alternating.
for (const [sdk, hydrated] of [
	['simple', false],
	['react', true],
] as const)
	test(`${sdk}: initial token before first socket admits offline writes hydrated=${hydrated}`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write(
			'A',
			JSON.stringify([1, 'A', 'collection', 'preparing:rows', 'rows', null, '', '{}', true]),
			'[{"_id":"one","name":"saved"}]',
		)
		const kit = createKit({ client: net.client, adapter, scope: 'A' })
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
			if (hydrated) await rows.preload()
			net.client.setAuth(
				async () => 'initial-A',
				() => {},
			)
			await tick()
			expect(net.client.connectionState()).toMatchObject({
				connectionCount: 0,
				isWebSocketConnected: false,
			})
			const reply = rows.mutations.rename({ name: 'offline' }),
				caller = observe(reply)
			await reply.stored
			await expect.poll(() => rows.toArray.map((row) => row.name)).toEqual(['offline'])
			expect(caller.status).toBe('pending')
			expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
			expect(net.mutations()).toHaveLength(0)
			net.open()
			await tick()
			expect(net.mutations()).toHaveLength(0)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
			await expect.poll(() => net.mutations().length).toBe(1)
			net.rejectMutation()
			await expect.poll(() => caller.status).toBe('rejected')
		} finally {
			if (net.client.connectionState().connectionCount === 0) net.open()
			await kit.close()
			await net.client.close()
		}
	})
for (const sdk of ['simple', 'react'] as const) {
	for (const end of ['activate', 'reject', 'identity', 'confirmed-identity', 'retire'] as const)
		if (end.includes('identity') || (sdk === 'simple') === (end !== 'reject'))
			test(`${sdk}: mutation during confirmed preparation ${end}`, async () => {
				const net = nativeClient(sdk),
					raw = memoryAdapter()
				const registry = openedScopeRegistry({ adapter: raw, deployment: 'test' }),
					adapter = registry.adapter
				const key = JSON.stringify([
					1,
					'A',
					'collection',
					'preparing:rows',
					'rows',
					null,
					'',
					'{}',
					true,
				])
				await adapter.write('A', key, '[{"_id":"one","name":"saved"}]')
				let release!: () => void,
					reject!: (error: Error) => void,
					preparing = false
				const held = new Promise<void>((yes, no) => {
					release = yes
					reject = no
				})
				const kit = createKit({
					client: net.client,
					adapter,
					scope: 'A',
					beforeScope: async (_, state) => {
						if (state.confirmed) {
							preparing = true
							await held
							if (end === 'activate') await registry.activate('A')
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
					net.open()
					net.client.setAuth(
						async () => 'token-A',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
					await expect.poll(() => preparing).toBe(true)
					const reply = rows.mutations.rename({ name: 'predicted' })
					const caller = observe(reply),
						stored = observe(reply.stored)
					expect.soft(rows.toArray.map((row) => row.name)).toEqual(['predicted'])
					await tick()
					expect.soft(caller.status).toBe('pending')
					expect.soft(stored.status).toBe('pending')
					expect(await raw.outbox!('A', (state) => state.entries.length)).toBe(0)
					expect(net.mutations()).toHaveLength(0)
					if (end === 'reject') reject(new Error('preparation refused'))
					else {
						if (end === 'identity' || end === 'confirmed-identity') {
							net.client.setAuth(
								async () => 'token-B',
								() => {},
							)
							await tick()
							if (end === 'confirmed-identity')
								net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'B' }])
						}
						if (end === 'retire' || end === 'activate')
							await registry.purgeOtherScopes({ keep: 'other' })
						release()
					}
					if (end === 'activate') {
						await kit.setScope('A')
						await reply.stored
						expect(await raw.scopeRegistry!.epoch('A')).toBeGreaterThan(0)
						if (!net.mutations().length)
							net.transition(net.adds().at(-1)!.queryId, 'success', [
								{ _id: 'one', name: 'server' },
							])
						expect(caller.status).toBe('pending')
						await expect.poll(() => net.mutations().length).toBe(1)
						net.rejectMutation()
						await expect.poll(() => caller.status).toBe('rejected')
					} else {
						await expect.poll(() => stored.status).toBe('rejected')
						expect(caller.code).toBe(
							end === 'reject'
								? 'SCOPE_PREPARATION_FAILED'
								: end === 'retire'
									? 'SCOPE_RETIRED'
									: 'VIEWER_UNCONFIRMED',
						)
						expect(await raw.outbox!('A', (state) => state.entries.length)).toBe(0)
						expect(net.mutations()).toHaveLength(0)
					}
				} finally {
					release()
					await kit.close().catch(() => {})
					await net.client.close()
					registry.close()
				}
			})
	for (const scope of sdk === 'simple' ? ([null, 'closed'] as const) : [])
		test(`${sdk}: ${scope} mutation rejects with a stable code`, async () => {
			const net = nativeClient(sdk),
				kit = createKit({ client: net.client, scope: null })
			const rows = kit.collection({ id: 'rows', query, mutations: { mutation } })
			net.open()
			if (scope === 'closed') await kit.close()
			const reply = rows.mutations.mutation({ name: 'no' })
			await expect(reply).rejects.toMatchObject({
				code: scope === 'closed' ? 'KIT_SCOPE_UNAVAILABLE' : 'VIEWER_UNCONFIRMED',
			})
			await expect(reply.stored).rejects.toMatchObject({
				code: scope === 'closed' ? 'KIT_SCOPE_UNAVAILABLE' : 'VIEWER_UNCONFIRMED',
			})
			await kit.close().catch(() => {})
			await net.client.close()
		})
}

for (const [sdk, boundary] of [
	['simple', 'applied'],
	['react', 'applied'],
	['simple', 'switching'],
] as const)
	test(`${sdk}: ${boundary} identity rejects immediately without admission`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		let release!: () => void,
			entered = false
		const held = new Promise<void>((yes) => {
			release = yes
		})
		const kit = createKit({
			client: net.client,
			adapter,
			scope: 'A',
			beforeScope:
				boundary === 'switching'
					? (scope) => {
							if (scope === 'B') {
								entered = true
								return held
							}
						}
					: undefined,
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { mutation } })
		let opening: Promise<void> | undefined
		try {
			const loading = rows.preload()
			await tick()
			net.open()
			net.client.setAuth(
				async () => 'A',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'A' }])
			await loading
			await rows.utils.awaitSync()
			if (boundary === 'applied') {
				net.client.setAuth(
					async () => 'B',
					() => {},
				)
				await tick()
			} else {
				opening = kit.setScope('B')
				await expect.poll(() => entered).toBe(true)
			}
			const reply = rows.mutations.mutation({ name: 'refused' })
			const code = boundary === 'applied' ? 'VIEWER_UNCONFIRMED' : 'KIT_SCOPE_UNAVAILABLE'
			await expect(reply).rejects.toMatchObject({ code })
			await expect(reply.stored).rejects.toMatchObject({ code })
			expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
			expect(await adapter.outbox!('B', (state) => state.entries.length)).toBe(0)
			expect(net.mutations()).toHaveLength(0)
		} finally {
			release()
			await opening?.catch(() => {})
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})

for (const [sdk, scenario] of [
	['simple', 'insert-key'],
	['react', 'invalid-args'],
	['simple', 'unconfirmed-identity'],
	['react', 'unconfirmed-identity'],
] as const)
	test(`${sdk}: preparation ${scenario} retains identity and observes hook failure`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		const key = JSON.stringify([
			1,
			'A',
			'collection',
			'preparing:rows',
			'rows',
			null,
			'',
			'{}',
			true,
		])
		await adapter.write('A', key, '[{"_id":"one","name":"saved"}]')
		let release!: () => void,
			reject!: (error: Error) => void,
			preparing = false
		const gate = new Promise<void>((yes, no) => {
			release = yes
			reject = no
		})
		const unhandled: Error[] = []
		const recordUnhandled = (error: Error) => {
			unhandled.push(error)
		}
		process.on('unhandledRejection', recordUnhandled)
		const localIds: string[] = []
		const kit = createKit({
			client: net.client,
			adapter,
			scope: 'A',
			beforeScope: async (_, state) => {
				if (state.confirmed) {
					preparing = true
					await gate
				}
			},
		})
		const rows = kit.collection({
			id: 'rows',
			query,
			mutations: {
				insert: {
					mutation,
					optimistic: (args, tx) => {
						const id = tx.localId()
						localIds.push(id)
						tx.insert({ _id: id, name: args.name })
					},
				},
			},
		})
		try {
			await rows.preload()
			net.open()
			net.client.setAuth(
				async () => 'A',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
			await expect.poll(() => preparing).toBe(true)
			if (scenario === 'unconfirmed-identity') {
				net.client.setAuth(
					async () => 'B',
					() => {},
				)
				await tick()
			}
			// Deliberately cross the serializer boundary with an unsupported Convex value.
			const input =
				scenario === 'invalid-args'
					? { name: 'invalid', unsupported: () => {} }
					: { name: 'inserted' }
			const reply = rows.mutations.insert(input)
			const caller = observe(reply),
				stored = observe(reply.stored)
			if (scenario === 'insert-key') {
				const preview = rows.toArray.find((row) => row.name === 'inserted')!
				expect(preview).toBeDefined()
				const rendererKey = rows.utils.getRowKey(preview)
				expect(stored.status).toBe('pending')
				release()
				await kit.setScope('A')
				await reply.stored
				await expect.poll(() => rows.toArray.some((row) => row.name === 'inserted')).toBe(true)
				const queued = rows.toArray.find((row) => row.name === 'inserted')!
				expect(queued._id).toBe(preview._id)
				expect(rows.utils.getRowKey(queued)).toBe(rendererKey)
				expect(new Set(localIds).size).toBe(1)
				expect(await adapter.outbox!('A', (state) => state.entries[0]?.clientKey)).toBe(preview._id)
				expect(caller.status).toBe('pending')
			} else {
				await expect.poll(() => caller.status).toBe('rejected')
				expect(stored.status).toBe('rejected')
				reject(new Error('held hook failure after handled refusal'))
				for (let n = 0; n < 4; n++) await tick()
				expect(unhandled).toEqual([])
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(net.mutations()).toHaveLength(0)
			}
		} finally {
			release()
			await kit.close().catch(() => {})
			await net.client.close()
			process.off('unhandledRejection', recordUnhandled)
		}
	})
