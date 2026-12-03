// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, openedScopeRegistry } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('auth-evidence:rows')
const write = makeFunctionReference<'mutation', {}, null>('auth-evidence:write')
const key = JSON.stringify([
	1,
	'A',
	'collection',
	'auth-evidence:rows',
	'rows',
	null,
	'',
	'{}',
	true,
])
const saved = '[{"_id":"saved-A"}]'
const refusal = 'refusal:["A","auth-evidence:rows",{}]'
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 12; i++) await tick()
}
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	return { promise, resolve, reject }
}
async function seed(adapter: Awaited<ReturnType<typeof testStorage>>['store'], refused = true) {
	await adapter.write('A', key, saved)
	if (refused) await adapter.mark('A', refusal)
	const entry: DeliveryWrite = {
		id: 'queued',
		name: 'auth-evidence:write',
		args: '{}',
		fingerprint: 'rows\nwrite\nauth-evidence:write',
		createdAt: 1,
		collectionId: 'rows',
		targets: ['rows'],
		delivery: 'queued',
	}
	await adapter.outbox!('A', (state) => state.entries.push(entry))
}

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		for (const outcome of ['success', 'empty', 'refusal'] as const)
			for (const ending of ['token', 'null', 'throws', 'never'] as const)
				for (const prepared of [false, true])
					test(`${kind} ${sdk} anonymous ${outcome}, fetch ${ending}, beforeScope=${prepared}: applied and confirmed auth owns persistence and handoff`, async () => {
						const storage = await testStorage(kind),
							adapter = storage.store,
							net = nativeClient(sdk)
						await seed(adapter, prepared)
						const save = vi.spyOn(adapter, 'write')
						// The SDK discards setConfig's promise. Observe its rejection so the
						// throws case tests the paused state without an unhandled rejection.
						type AuthManager = {
							setConfig: (...args: Parameters<typeof net.client.setAuth>) => Promise<void>
						}
						// SAFETY: both installed SDKs delegate setAuth to this native authentication manager.
						// oxlint-disable-next-line anti-slop/no-chained-type-assertions -- Observe the SDK-discarded rejection without altering SDK auth state.
						const internals = net.client as unknown as {
							client: { authenticationManager: AuthManager }
							sync: { authenticationManager: AuthManager }
						}
						const manager = (sdk === 'simple' ? internals.client : internals.sync)
							.authenticationManager
						const configure = manager.setConfig.bind(manager)
						let fetchError: Error | undefined
						const observer = vi.spyOn(manager, 'setConfig').mockImplementation((...args) =>
							configure(...args).catch((error: Error) => {
								fetchError = error
							}),
						)
						const fetch = deferred<string | null>()
						let attempts = 0,
							confirmed = 0
						const execute = vi
							.spyOn(net.client, 'mutation')
							.mockImplementation(() => new Promise<null>(() => {}))
						const kit = createKit({
							client: net.client,
							adapter,
							scope: 'A',
							beforeScope: prepared
								? (_scope, state) => {
										if (state.confirmed) confirmed++
									}
								: undefined,
						})
						const rows = kit.collection({ id: 'rows', query, mutations: { write } })
						async function blocked() {
							await settle()
							expect.soft(execute).not.toHaveBeenCalled()
							expect.soft(net.mutations()).toHaveLength(0)
							expect.soft(confirmed).toBe(0)
							expect.soft(save).not.toHaveBeenCalled()
							expect.soft(await adapter.read('A', key)).toBe(prepared ? undefined : saved)
							if (prepared) expect.soft(await adapter.pending('A')).toContain(refusal)
							expect
								.soft(
									await adapter.outbox!('A', (state) =>
										// SAFETY: seed creates every outbox record as a DeliveryWrite.
										state.entries.map((e) => (e as DeliveryWrite).delivery),
									),
								)
								.toEqual(['queued'])
						}
						try {
							void rows.preload().catch(() => {})
							await settle()
							net.open()
							await tick()
							net.client.setAuth(
								() => {
									attempts++
									return fetch.promise
								},
								(authenticated) => {
									if (!authenticated) void kit.setScope(null)
								},
							)
							net.transition(
								net.adds().at(-1)!.queryId,
								outcome === 'refusal' ? 'failure' : 'success',
								outcome === 'empty' ? [] : [{ _id: 'anonymous' }],
								{ code: 'UNAUTHENTICATED' },
							)
							await blocked()
							if (ending === 'token') {
								fetch.resolve('token-A')
								await blocked()
								net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'authenticated-A' }])
								await expect.poll(() => execute.mock.calls.length).toBe(1)
								if (prepared) expect(confirmed).toBe(1)
								await expect.poll(() => adapter.pending('A')).not.toContain(refusal)
								await expect.poll(() => adapter.read('A', key)).toBe('[{"_id":"authenticated-A"}]')
							} else {
								if (ending === 'null') fetch.resolve(null)
								if (ending === 'throws') fetch.reject(new Error('token unavailable'))
								await blocked()
								if (ending === 'null') expect(attempts).toBe(2)
								if (ending === 'throws') expect(fetchError?.message).toBe('token unavailable')
							}
						} finally {
							await kit.close()
							await net.client.close()
							execute.mockRestore()
							observer.mockRestore()
							await storage.cleanup()
						}
					})

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const) {
		test(`${kind} ${sdk}: registry activates only for applied and confirmed auth`, async () => {
			const storage = await testStorage(kind),
				net = nativeClient(sdk)
			await seed(storage.store)
			const registry = openedScopeRegistry({ adapter: storage.store, deployment: 'auth-evidence' })
			const activate = vi.spyOn(registry, 'activate')
			const execute = vi
				.spyOn(net.client, 'mutation')
				.mockImplementation(() => new Promise<null>(() => {}))
			const fetch = deferred<string | null>()
			const kit = createKit({
				client: net.client,
				adapter: registry.adapter,
				scope: 'A',
				beforeScope: async (scope, { confirmed }) => {
					if (confirmed) await registry.activate(scope)
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				void rows.preload().catch(() => {})
				await settle()
				net.open()
				net.client.setAuth(
					() => fetch.promise,
					() => {},
				)
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'anonymous' }])
				await settle()
				expect(activate).not.toHaveBeenCalled()
				expect(execute).not.toHaveBeenCalled()
				expect(await storage.store.read('A', key)).toBeUndefined()
				fetch.resolve('token-A')
				await settle()
				expect(activate).not.toHaveBeenCalled()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'authenticated' }])
				await expect.poll(() => activate.mock.calls.length).toBe(1)
				await expect.poll(() => execute.mock.calls.length).toBe(1)
			} finally {
				await kit.close()
				await net.client.close()
				registry.close()
				await storage.cleanup()
			}
		})

		for (const reconnect of [false, true])
			test(`${kind} ${sdk}: auth loss reconnect=${reconnect} requires reconfirmation`, async () => {
				const storage = await testStorage(kind),
					adapter = storage.store,
					net = nativeClient(sdk)
				const execute = vi
					.spyOn(net.client, 'mutation')
					.mockImplementation(() => new Promise<null>(() => {}))
				const kit = createKit({ client: net.client, adapter, scope: 'A' })
				const rows = kit.collection({ id: 'rows', query, mutations: { write } })
				try {
					void rows.preload().catch(() => {})
					await settle()
					net.open()
					net.client.setAuth(
						async () => 'first-token',
						() => {},
					)
					await settle()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'confirmed' }])
					await expect.poll(() => adapter.read('A', key)).toBe('[{"_id":"confirmed"}]')
					if ('clearAuth' in net.client) net.client.clearAuth()
					else {
						net.client.setAuth(
							async () => null,
							() => {},
						)
						await settle()
					}
					if (reconnect) {
						net.disconnect()
						await net.reconnect()
					}
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'anonymous' }])
					await settle()
					expect(await adapter.read('A', key)).toBe('[{"_id":"confirmed"}]')
					const fetch = deferred<string | null>()
					net.client.setAuth(
						() => fetch.promise,
						() => {},
					)
					await settle()
					fetch.resolve('new-token')
					await settle()
					expect(await adapter.read('A', key)).toBe('[{"_id":"confirmed"}]')
					expect(execute).not.toHaveBeenCalled()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'reconfirmed' }])
					await expect.poll(() => adapter.read('A', key)).toBe('[{"_id":"reconfirmed"}]')
					void rows.mutations.write({}).catch(() => {})
					await expect.poll(() => execute.mock.calls.length).toBe(1)
				} finally {
					await kit.close()
					await net.client.close()
					await storage.cleanup()
				}
			})

		test(`${kind} ${sdk}: auth:false intentionally acknowledges anonymous results alongside authenticated policy`, async () => {
			const storage = await testStorage(kind),
				net = nativeClient(sdk)
			await seed(storage.store)
			const publicKey = JSON.stringify([
				1,
				'public',
				'collection',
				'auth-evidence:rows',
				'rows',
				null,
				'',
				'{}',
				true,
			])
			const publicRefusal = 'refusal:["public","auth-evidence:rows",{}]'
			await storage.store.mark('public', publicRefusal)
			const execute = vi.spyOn(net.client, 'mutation').mockResolvedValue(null)
			const required = createKit({ client: net.client, adapter: storage.store, scope: 'A' })
			const requiredRows = required.collection({ id: 'rows', query })
			const anonymous = createKit({
				client: net.client,
				adapter: storage.store,
				scope: 'public',
				auth: false,
			})
			const publicRows = anonymous.collection({ id: 'rows', query, mutations: { write } })
			try {
				void requiredRows.preload().catch(() => {})
				void publicRows.preload().catch(() => {})
				await settle()
				net.open()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'public' }])
				await expect.poll(() => publicRows.toArray.map((r) => r._id)).toEqual(['public'])
				expect(await storage.store.read('A', key)).toBeUndefined()
				expect(await storage.store.pending('A')).toContain(refusal)
				await expect.poll(() => storage.store.read('public', publicKey)).toBe('[{"_id":"public"}]')
				await expect.poll(() => storage.store.pending('public')).not.toContain(publicRefusal)
				await publicRows.mutations.write({})
				expect(execute).toHaveBeenCalledTimes(1)
			} finally {
				await required.close()
				await anonymous.close()
				await net.client.close()
				await storage.cleanup()
			}
		})
	}

for (const auth of [true, false])
	test(`custom host-owned client retains host evidence semantics auth=${auth}`, async () => {
		const storage = await testStorage('memory')
		let confirmed = false
		const kit = createKit({
			auth,
			scope: 'A',
			adapter: storage.store,
			beforeScope: (_scope, state) => {
				confirmed = state.confirmed
			},
			client: {
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([{ _id: 'host-confirmed' }]))
					const stop = () => {}
					return Object.assign(stop, {
						unsubscribe: stop,
						getCurrentValue: () => [{ _id: 'host-confirmed' }],
					})
				},
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		try {
			await rows.preload()
			expect(confirmed).toBe(true)
			expect(rows.toArray.map((r) => r._id)).toEqual(['host-confirmed'])
		} finally {
			await kit.close()
			await storage.cleanup()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: a slow first fetch resolving null never transfers queued work to the SDK or anonymous wire`, async () => {
		const storage = await testStorage('memory'),
			adapter = storage.store,
			net = nativeClient(sdk)
		await seed(adapter, false)
		const execute = vi.spyOn(net.client, 'mutation')
		const fetch = deferred<string | null>()
		let attempts = 0
		const kit = createKit({ client: net.client, adapter, scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		try {
			void rows.preload().catch(() => {})
			await settle()
			net.open()
			net.client.setAuth(
				() => {
					attempts++
					return fetch.promise
				},
				(authenticated) => {
					if (!authenticated) void kit.setScope(null)
				},
			)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'anonymous' }])
			await new Promise((resolve) => setTimeout(resolve, 2000))
			expect(execute).not.toHaveBeenCalled()
			fetch.resolve(null)
			await settle()
			expect(attempts).toBe(2)
			expect(execute).not.toHaveBeenCalled()
			expect(net.mutations()).toHaveLength(0)
			expect(await adapter.read('A', key)).toBe(saved)
			expect(await adapter.pending('A')).toEqual([])
		} finally {
			if (net.mutations().length) net.rejectMutation()
			await kit.close()
			await net.client.close()
			await storage.cleanup()
		}
	})

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		test(`${kind} ${sdk}: unset auth cannot confirm anonymous evidence`, async () => {
			const storage = await testStorage(kind),
				adapter = storage.store,
				net = nativeClient(sdk)
			await seed(adapter, false)
			const execute = vi.spyOn(net.client, 'mutation')
			const save = vi.spyOn(adapter, 'write')
			let confirmed = false
			const kit = createKit({
				client: net.client,
				adapter,
				scope: 'A',
				beforeScope: (_scope, state) => {
					confirmed ||= state.confirmed
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				await rows.preload()
				net.open()
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				await settle()
				await rows.utils.flushWrites()
				expect(confirmed).toBe(false)
				expect(execute).not.toHaveBeenCalled()
				expect(save).not.toHaveBeenCalled()
				expect(await adapter.read('A', key)).toBe(saved)
			} finally {
				if (net.mutations().length) net.rejectMutation()
				await kit.close()
				await net.client.close()
				await storage.cleanup()
			}
		})
