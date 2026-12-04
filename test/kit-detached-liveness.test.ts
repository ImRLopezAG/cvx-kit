// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import {
	createKit,
	openedScopeRegistry,
	createMemoryInvalidationChannel,
	type SyncInvalidation,
	type SyncPersistence,
} from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('liveness:rows')
const write = makeFunctionReference<'mutation', {}, string>('liveness:write')
function transport() {
	let online = false,
		calls = 0
	let resolve!: (value: string) => void, reject!: (cause: Error) => void
	const native = new Promise<string>((yes, no) => {
		resolve = yes
		reject = no
	})
	const client = {
		// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Accept the generic SDK query signature; this fixture only serves liveness rows.
		onUpdate(_query: unknown, _args: unknown, yes: (value: { _id: string }[]) => void) {
			queueMicrotask(() => yes([{ _id: 'A' }]))
			const off = () => {}
			return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
		},
		connectionState: () => ({ isWebSocketConnected: online }),
		mutation: async <R>(_ref: R) => {
			calls++
			// SAFETY: only the declared string-returning liveness mutation uses this transport.
			return native as Promise<FunctionReturnType<R & typeof write>>
		},
	}
	return {
		client,
		resolve: (value: string) => resolve(value),
		reject: (cause: Error) => reject(cause),
		online: () => {
			online = true
		},
		calls: () => calls,
	}
}
function oneShotFailure(storage: SyncPersistence) {
	let fail = false,
		failures = 0
	const adapter: SyncPersistence = {
		...storage,
		async outbox(scope, change, select) {
			if (fail) {
				fail = false
				failures++
				throw new Error('one-shot acknowledgement outage')
			}
			return storage.outbox!(scope, change, select)
		},
	}
	return {
		adapter,
		arm() {
			fail = true
		},
		failures: () => failures,
	}
}
function observe<T>(reply: Promise<T>) {
	let result:
		| { status: 'pending' }
		| { status: 'success'; value: T }
		| { status: 'error'; error: Error } = { status: 'pending' }
	void reply.then(
		(value) => {
			result = { status: 'success', value }
		},
		(error) => {
			result = { status: 'error', error }
		},
	)
	return () => result
}
// Liveness is kit logic over shared outbox planning: one adapter per test
// (IndexedDB for asynchronous transactions, memory otherwise). The SDK only
// matters for the evidence plumbing, so each native test runs each SDK once.

for (const serverLedger of [false, true])
	for (const kind of ['indexeddb'] as const) {
		test(`${kind} ledger=${serverLedger}: detached registry retirement settles only its old lifetime`, async () => {
			const fixture = await testStorage(kind),
				net = transport()
			const channel = createMemoryInvalidationChannel(),
				messages: SyncInvalidation[] = []
			channel.subscribe((message) => messages.push(message))
			const registry = openedScopeRegistry({
				adapter: fixture.store,
				deployment: 'liveness',
				channel,
			})
			await registry.activate('A')
			const kit = createKit({
				client: net.client,
				adapter: registry.adapter,
				scope: 'A',
				serverLedger,
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				await rows.preload()
				const old = observe(rows.mutations.write({}))
				await rows.utils.flushWrites()
				await kit.setScope(null)
				expect(old().status).toBe('pending')
				expect((await registry.purgeOtherScopes({ keep: 'B' })).purged).toEqual(['A'])
				expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
				await expect.poll(() => old().status, { timeout: 300 }).toBe('error')
				expect(old()).toMatchObject({ error: { message: expect.stringMatching(/retir/i) } })
				await registry.activate('A')
				await kit.setScope('A')
				await rows.preload()
				const fresh = observe(rows.mutations.write({}))
				await rows.utils.flushWrites()
				for (const message of messages.filter((message) => message.kind === 'retire'))
					channel.publish(message)
				await rows.utils.flushWrites()
				expect(fresh().status).toBe('pending')
				expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
				expect(net.calls()).toBe(0)
			} finally {
				await kit.close()
				registry.close()
				await fixture.cleanup()
			}
		})
	}

for (const serverLedger of [false, true])
	for (const kind of ['memory'] as const)
		for (const outcome of ['success', 'rejection'] as const) {
			test(`${kind} ledger=${serverLedger}: detached native ${outcome} survives one acknowledgement failure without reopen`, async () => {
				const fixture = await testStorage(kind),
					net = transport()
				const disk = oneShotFailure(fixture.store),
					adapter = disk.adapter
				net.online()
				const kit = createKit({
					client: net.client,
					adapter,
					scope: 'A',
					serverLedger,
					writes: { retryMs: 10 },
				})
				const rows = kit.collection({ id: 'rows', query, mutations: { write } })
				try {
					await rows.preload()
					const result = observe(rows.mutations.write({}))
					await expect.poll(net.calls).toBe(1)
					await kit.setScope(null)
					disk.arm()
					if (outcome === 'success') net.resolve('own-result')
					else net.reject(new Error('definitive-native-rejection'))
					await expect
						.poll(() => result().status, { timeout: 1000 })
						.toBe(outcome === 'success' ? 'success' : 'error')
					expect(result()).toMatchObject(
						outcome === 'success'
							? { value: 'own-result' }
							: { error: { message: expect.stringContaining('definitive-native-rejection') } },
					)
					await expect
						.poll(async () => fixture.store.outbox!('A', (state) => state.entries.length), {
							timeout: 1000,
						})
						.toBe(0)
					expect(disk.failures()).toBe(1)
					expect(net.calls()).toBe(1)
				} finally {
					await kit.close()
					await fixture.cleanup()
				}
			})
		}

for (const [serverLedger, detached] of [
	[false, true],
	[true, false],
] as const)
	for (const kind of ['indexeddb'] as const) {
		test(`${kind} ledger=${serverLedger}: terminal kit close rejects ${detached ? 'previously detached' : 'attached'} unsent caller but retains delivery`, async () => {
			const fixture = await testStorage(kind),
				net = transport()
			const options = {
				client: net.client,
				adapter: fixture.store,
				scope: 'A',
				serverLedger,
				writes: { retryMs: 10 },
			}
			const kit = createKit(options)
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			let reopened: ReturnType<typeof createKit> | undefined
			try {
				await rows.preload()
				const old = observe(rows.mutations.write({}))
				await rows.utils.flushWrites()
				if (detached) {
					await kit.setScope(null)
					expect(old().status).toBe('pending')
				}
				await kit.close()
				await expect.poll(() => old().status, { timeout: 300 }).toBe('error')
				expect(old()).toMatchObject({
					error: {
						code: 'WRITE_STORED_ON_CLOSE',
						message: expect.stringMatching(/still stored/i),
					},
				})
				expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
				expect(net.calls()).toBe(0)
				net.online()
				reopened = createKit(options)
				const next = reopened.collection({ id: 'rows', query, mutations: { write } })
				await next.preload()
				await expect.poll(net.calls).toBe(1)
				net.resolve('later-native-result')
				await next.utils.flushWrites()
				const retained = await fixture.store.outbox!('A', (state) => state.entries)
				expect(retained.filter((entry) => !entry.settled)).toEqual([])
				expect(retained).toMatchObject([
					{ settled: { at: expect.any(Number), result: JSON.stringify('later-native-result') } },
				])
				expect(next.utils.getWriteState().pendingCount).toBe(0)
				await next.utils.flushWrites()
				expect(net.calls()).toBe(1)
				expect(old()).toMatchObject({ status: 'error', error: { code: 'WRITE_STORED_ON_CLOSE' } })
			} finally {
				await reopened?.close()
				await kit.close()
				await fixture.cleanup()
			}
		})
	}

for (const kind of ['memory'] as const)
	for (const serverLedger of [false, true])
		test(`${kind} ledger=${serverLedger}: scope switch preserves caller and next open consumes own native result without uncertainty`, async () => {
			const fixture = await testStorage(kind),
				net = transport()
			net.online()
			const kit = createKit({
				client: net.client,
				adapter: fixture.store,
				scope: 'A',
				serverLedger,
				writes: { retryMs: 10 },
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				await rows.preload()
				const result = observe(rows.mutations.write({}))
				await expect.poll(net.calls).toBe(1)
				await kit.setScope(null)
				expect(result().status).toBe('pending')
				await kit.setScope('A')
				await rows.preload()
				expect(
					rows.utils.getWriteState().pending.every((entry) => entry.status !== 'uncertain'),
				).toBe(true)
				net.resolve('own-result')
				await expect.poll(() => result()).toEqual({ status: 'success', value: 'own-result' })
				await rows.utils.flushWrites()
				expect(net.calls()).toBe(1)
				expect(rows.utils.getWriteState().pending).toEqual([])
				expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
			} finally {
				await kit.close()
				await fixture.cleanup()
			}
		})

for (const [sdk, serverLedger] of [
	['simple', false],
	['react', true],
] as const)
	for (const kind of ['indexeddb'] as const) {
		test(`${sdk} ${kind} ledger=${serverLedger}: native SDK detached retirement settles caller`, async () => {
			const fixture = await testStorage(kind),
				net = nativeClient(sdk)
			const registry = openedScopeRegistry({
				adapter: fixture.store,
				deployment: 'native-liveness',
			})
			await registry.activate('A')
			const kit = createKit({
				auth: false,
				client: net.client,
				adapter: registry.adapter,
				scope: 'A',
				serverLedger,
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				const loading = rows.preload()
				await new Promise<void>((resolve) => setImmediate(resolve))
				net.open()
				await expect.poll(() => net.adds().length).toBe(1)
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				await loading
				net.disconnect()
				const result = observe(rows.mutations.write({}))
				await rows.utils.flushWrites()
				await kit.setScope(null)
				expect(result().status).toBe('pending')
				await registry.purgeOtherScopes({ keep: 'B' })
				await expect.poll(() => result().status, { timeout: 300 }).toBe('error')
				expect(result()).toMatchObject({ error: { message: expect.stringMatching(/retir/i) } })
				expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(net.mutations()).toHaveLength(0)
			} finally {
				await kit.close()
				registry.close()
				await net.client.close()
				await fixture.cleanup()
			}
		})
	}

for (const [sdk, serverLedger] of [
	['simple', true],
	['react', false],
] as const)
	for (const kind of ['memory'] as const) {
		test(`${sdk} ${kind} ledger=${serverLedger}: native definitive rejection after detachment repairs failed acknowledgement without reopen`, async () => {
			const fixture = await testStorage(kind),
				net = nativeClient(sdk)
			const disk = oneShotFailure(fixture.store),
				adapter = disk.adapter
			const kit = createKit({
				auth: false,
				client: net.client,
				adapter,
				scope: 'A',
				serverLedger,
				writes: { retryMs: 10 },
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				const loading = rows.preload()
				await new Promise<void>((resolve) => setImmediate(resolve))
				net.open()
				await expect.poll(() => net.adds().length).toBe(1)
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				await loading
				const result = observe(rows.mutations.write({}))
				await expect.poll(() => net.mutations().length).toBe(1)
				await kit.setScope(null)
				disk.arm()
				net.rejectMutation()
				await expect.poll(() => result().status, { timeout: 1000 }).toBe('error')
				expect(result()).toMatchObject({ error: { message: expect.stringMatching(/rejected/) } })
				await expect
					.poll(async () => fixture.store.outbox!('A', (state) => state.entries.length), {
						timeout: 1000,
					})
					.toBe(0)
				expect(disk.failures()).toBe(1)
				expect(net.mutations()).toHaveLength(1)
			} finally {
				await kit.close()
				await net.client.close()
				await fixture.cleanup()
			}
		})
	}

for (const kind of ['indexeddb'] as const)
	test(`${kind}: fallback next open repairs its own known native success without uncertainty or resend`, async () => {
		const fixture = await testStorage(kind),
			net = transport()
		const disk = oneShotFailure(fixture.store),
			adapter = disk.adapter
		net.online()
		const options = {
			client: net.client,
			adapter,
			scope: 'A',
			serverLedger: false,
			writes: { retryMs: 100000 },
		}
		const first = createKit(options)
		const rows = first.collection({ id: 'rows', query, mutations: { write } })
		let next: ReturnType<typeof createKit> | undefined
		try {
			await rows.preload()
			const result = observe(rows.mutations.write({}))
			await expect.poll(net.calls).toBe(1)
			await first.setScope(null)
			disk.arm()
			net.resolve('own-result')
			await expect
				.poll(() => result(), { timeout: 500 })
				.toEqual({ status: 'success', value: 'own-result' })
			expect(disk.failures()).toBe(1)
			expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
			next = createKit(options)
			const adopted = next.collection({ id: 'rows', query, mutations: { write } })
			const statuses: string[] = []
			const off = adopted.utils.subscribeWrites(() =>
				statuses.push(...adopted.utils.getWriteState().pending.map((entry) => entry.status)),
			)
			try {
				await adopted.preload()
				await adopted.utils.flushWrites()
				expect(statuses).not.toContain('uncertain')
				expect(adopted.utils.getWriteState().pending).toEqual([])
				expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(net.calls()).toBe(1)
				expect(result()).toEqual({ status: 'success', value: 'own-result' })
			} finally {
				off()
			}
		} finally {
			await next?.close()
			await first.close().catch(() => {})
			await fixture.cleanup()
		}
	})

for (const kind of ['memory'] as const)
	for (const serverLedger of [false, true])
		test(`${kind} ledger=${serverLedger}: abandoned native result expires at five minutes without resend`, async () => {
			const fixture = await testStorage(kind),
				net = transport()
			const options = { client: net.client, adapter: fixture.store, scope: 'A', serverLedger }
			const first = createKit(options)
			const rows = first.collection({ id: 'rows', query, mutations: { write } })
			let peer: ReturnType<typeof createKit> | undefined
			const clock = vi.spyOn(Date, 'now')
			try {
				await rows.preload()
				const original = observe(rows.mutations.write({}))
				await rows.utils.flushWrites()
				await first.close()
				await expect.poll(() => original().status).toBe('error')
				net.online()
				peer = createKit(options)
				const next = peer.collection({ id: 'rows', query, mutations: { write } })
				await next.preload()
				await expect.poll(net.calls).toBe(1)
				net.resolve('abandoned-result')
				await next.utils.flushWrites()
				const retained = await fixture.store.outbox!('A', (state) => state.entries)
				expect(retained).toMatchObject([
					{ settled: { at: expect.any(Number), result: JSON.stringify('abandoned-result') } },
				])
				const settledAt = retained[0].settled!.at
				clock.mockReturnValue(settledAt + 5 * 60000 - 1)
				await next.utils.flushWrites()
				expect(await fixture.store.outbox!('A', (state) => state.entries)).toEqual(retained)
				expect(next.utils.getWriteState().pendingCount).toBe(0)
				expect(net.calls()).toBe(1)
				clock.mockReturnValue(settledAt + 5 * 60000)
				await next.utils.flushWrites()
				expect(await fixture.store.outbox!('A', (state) => state.entries)).toEqual([])
				await next.utils.flushWrites()
				expect(net.calls()).toBe(1)
				expect(original()).toMatchObject({
					status: 'error',
					error: { code: 'WRITE_STORED_ON_CLOSE' },
				})
			} finally {
				clock.mockRestore()
				await peer?.close()
				await first.close()
				await fixture.cleanup()
			}
		})
