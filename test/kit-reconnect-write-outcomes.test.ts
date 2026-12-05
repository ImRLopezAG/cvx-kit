// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string; label: string }[]>(
	'reconnectOutcomes:rows',
)
const mutation = makeFunctionReference<'mutation', { label: string }, null>(
	'reconnectOutcomes:write',
)
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 10; i++) await tick()
}
interface Outcome {
	status: string
	error?: Error
}
function observe(promise: Promise<unknown>) {
	const state: Outcome = { status: 'pending' }
	void promise.then(
		() => {
			state.status = 'resolved'
		},
		(error: Error) => {
			state.status = 'rejected'
			state.error = error
		},
	)
	return state
}
async function setup(sdk: 'simple' | 'react', optimistic = true) {
	const net = nativeClient(sdk)
	const adapter = memoryAdapter()
	const kit = createKit({ client: net.client, adapter, scope: 'A' })
	const rows = kit.collection({
		id: 'rows',
		query,
		mutations: {
			write: {
				mutation,
				optimistic(args, tx) {
					if (!optimistic) return
					tx.update('one', (row) => {
						row.label = args.label
					})
				},
			},
		},
	})
	void rows.preload().catch(() => {})
	await settle()
	net.open()
	net.client.setAuth(
		async () => 'viewer-A',
		() => {},
	)
	await settle()
	net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', label: 'initial' }])
	await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
	let serverLabel = 'initial'
	const applied = new Map<number | undefined, number>()
	const received: (number | undefined)[] = []
	function apply() {
		for (const message of net.mutations()) {
			received.push(message.requestId)
			if (!applied.has(message.requestId)) {
				applied.set(message.requestId, 1)
				// SAFETY: all mutations in this fixture use the declared { label } mutation args.
				const input = (message as typeof message & { args: { label: string }[] }).args[0]!
				serverLabel = input.label
			}
		}
	}
	function answer() {
		net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', label: serverLabel }])
	}
	return { net, kit, rows, adapter, applied, received, apply, answer }
}

// Writes take the same kit path on both SDKs (client.mutation); each shape runs on one SDK,
// alternating so both stay covered. Query evidence per SDK is covered in kit-native-client.
{
	for (const [sdk, cut] of [
		['simple', 'before-send'],
		['react', 'sent-noack'],
		['simple', 'acked-before-query'],
	] as const) {
		test(`${sdk}: applied kit result survives reconnect at ${cut}`, async () => {
			const f = await setup(sdk)
			try {
				if (cut === 'before-send') f.net.disconnect()
				const reply = f.rows.mutations.write({ label: cut })
				const result = observe(reply)
				await reply.stored
				if (cut !== 'before-send') {
					await expect.poll(() => f.net.mutations().length).toBe(1)
					f.apply()
					if (cut === 'acked-before-query') f.net.resolveMutation()
					f.net.disconnect()
				}
				await f.net.reconnect()
				await settle()
				// Confirm the same viewer before admitting any further durable sends.
				f.answer()
				await expect.poll(() => f.net.mutations().length).toBe(1)
				f.apply()
				// Keep the local native result pending while fresh query evidence can retire delivery.
				await new Promise((resolve) => setTimeout(resolve, 700))
				f.net.resolveMutation()
				f.answer()
				await expect.poll(() => result.status, { timeout: 750 }).toBe('resolved')
				expect(f.applied.size).toBe(1)
				expect([...f.applied.values()]).toEqual([1])
				await expect.poll(() => f.rows.utils.getWriteState().pendingCount).toBe(0)
				await expect.poll(() => f.rows.utils.getWriteState().canDeliver).toBe(true)
			} finally {
				await f.kit.close()
				await f.net.client.close()
			}
		})
	}
	for (const [sdk, issued] of [
		['react', 'offline'],
		['simple', 'confirming'],
		['react', 'just-live'],
	] as const) {
		test(`${sdk}: same-viewer ${issued} write is stored and resolves after reconnect`, async () => {
			const f = await setup(sdk)
			try {
				f.net.disconnect()
				if (issued !== 'offline') {
					await f.net.reconnect()
					await settle()
					if (issued === 'just-live') {
						f.answer()
						await expect.poll(() => f.rows.utils.getWriteState().canDeliver).toBe(true)
					} else {
						expect(f.rows.utils.getWriteState().pauseReason).toBe('confirming')
					}
				}
				const reply = f.rows.mutations.write({ label: issued })
				const stored = observe(reply.stored),
					result = observe(reply)
				await expect.poll(() => stored.status, { timeout: 750 }).toBe('resolved')
				expect(await f.adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
				if (issued === 'offline') await f.net.reconnect()
				f.answer()
				await expect.poll(() => f.net.mutations().length).toBe(1)
				f.apply()
				f.net.resolveMutation()
				f.answer()
				await expect.poll(() => result.status, { timeout: 750 }).toBe('resolved')
				expect([...f.applied.values()]).toEqual([1])
			} finally {
				await f.kit.close()
				await f.net.client.close()
			}
		})
	}
}

for (const sdk of ['simple'] as const)
	test(`${sdk}: interleaved kit and native requests retain outcomes across reconnect`, async () => {
		const f = await setup(sdk, false)
		try {
			const first = f.rows.mutations.write({ label: 'kit-first' })
			const firstResult = observe(first)
			await first.stored
			await expect.poll(() => f.net.mutations().length).toBe(1)
			const plain = f.net.client.mutation(mutation, { label: 'native-first' })
			const plainResult = observe(plain)
			const parallel = f.rows.mutations.write({ label: 'kit-queued' })
			const parallelResult = observe(parallel)
			await parallel.stored
			const lastNative = f.net.client.mutation(mutation, { label: 'native-last' })
			const lastNativeResult = observe(lastNative)
			await expect.poll(() => f.net.mutations().length).toBe(3)
			f.apply()
			const originalIds = f.net.mutations().map((message) => message.requestId)
			// One response is acknowledged before its query timestamp is observed.
			f.net.resolveMutation(originalIds[1])
			f.net.disconnect()
			await f.net.reconnect()
			await settle()
			f.answer()
			f.apply()
			expect(
				f.net
					.mutations()
					.slice(0, 3)
					.map((message) => message.requestId)
					.sort(),
			).toEqual(originalIds.sort())
			await new Promise((resolve) => setTimeout(resolve, 700))
			// Out-of-order delayed replies; server applications remain deduplicated by requestID.
			for (const id of [...originalIds].reverse()) f.net.resolveMutation(id)
			f.answer()
			await expect.poll(() => f.rows.utils.getWriteState().canDeliver).toBe(true)
			const late = f.rows.mutations.write({ label: 'kit-just-live' })
			const lateResult = observe(late)
			await late.stored
			await expect.poll(() => f.net.mutations().length).toBe(4)
			f.apply()
			f.net.resolveMutation(f.net.mutations().at(-1)!.requestId)
			f.answer()
			await expect.poll(() => f.net.mutations().length).toBe(5)
			f.apply()
			f.net.resolveMutation(f.net.mutations().at(-1)!.requestId)
			f.answer()
			await expect
				.poll(
					() =>
						[firstResult, plainResult, parallelResult, lastNativeResult, lateResult].map(
							(result) => result.status,
						),
					{ timeout: 1000 },
				)
				.toEqual(Array(5).fill('resolved'))
			expect(f.applied.size).toBe(5)
			expect([...f.applied.values()]).toEqual(Array(5).fill(1))
			await expect.poll(() => f.rows.utils.getWriteState().pendingCount).toBe(0)
			await expect.poll(() => f.rows.utils.getWriteState().canDeliver).toBe(true)
		} finally {
			await f.kit.close()
			await f.net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk}: durable terminal observation waits for its pending native outcome`, async () => {
		const f = await setup(sdk)
		const storage = memoryAdapter()
		const queue = deliveryQueue({
			storage,
			scope: 'terminal-before-reply',
			online: () => true,
			ledger: <T>(action: () => Promise<T>) => action(),
			execute: () => f.net.client.mutation(mutation, { label: 'applied-before-reply' }),
		})
		queue.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => true,
			confirmed() {},
		})
		try {
			const reply = queue.enqueue('write', 'reconnectOutcomes:write', {})
			const result = observe(reply)
			await reply.stored
			await expect.poll(() => f.net.mutations().length).toBe(1)
			f.apply()
			// Another recovery runner's fresh landed read removes the durable record
			// while this process still owns the SDK promise for the same applied call.
			await storage.outbox!('terminal-before-reply', (state) => {
				state.entries = []
			})
			void queue.retry().catch(() => {})
			await settle()
			expect
				.soft(result.status, 'terminal storage evidence cannot replace a pending local result')
				.toBe('pending')
			f.net.resolveMutation()
			f.answer()
			await expect.poll(() => result.status, { timeout: 750 }).toBe('resolved')
			expect([...f.applied.values()]).toEqual([1])
		} finally {
			await queue.close()
			await f.kit.close()
			await f.net.client.close()
		}
	})

for (const [sdk, change] of [
	['react', 'clear'],
	['simple', 'different'],
] as const)
	test(`${sdk}: ${change} identity cannot use same-viewer reconnect admission`, async () => {
		const f = await setup(sdk)
		try {
			f.net.disconnect()
			await f.net.reconnect()
			if (change === 'clear')
				f.net.client.setAuth(
					async () => null,
					() => {},
				)
			else
				f.net.client.setAuth(
					async () => 'different-viewer-B',
					() => {},
				)
			await settle()
			const reply = f.rows.mutations.write({ label: 'must-not-store' })
			const stored = observe(reply.stored),
				result = observe(reply)
			await expect.poll(() => stored.status).toBe('rejected')
			await expect.poll(() => result.status).toBe('rejected')
			expect(await f.adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
			expect(f.net.mutations()).toHaveLength(0)
		} finally {
			await f.kit.close()
			await f.net.client.close()
		}
	})

test('durable removal without a local native result has a typed unknown outcome', async () => {
	const storage = memoryAdapter()
	const queue = deliveryQueue({
		storage,
		scope: 'unknown-terminal',
		online: () => false,
		ledger: <T>(action: () => Promise<T>) => action(),
		execute: async () => null,
	})
	queue.register('write', {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => true,
		confirmed() {},
	})
	try {
		const reply = queue.enqueue('write', 'reconnectOutcomes:write', {})
		const result = observe(reply)
		await reply.stored
		await storage.outbox!('unknown-terminal', (state) => {
			state.entries = []
		})
		await queue.retry()
		await expect.poll(() => result.status).toBe('rejected')
		expect(result.error).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
	} finally {
		await queue.close()
	}
})

for (const rejection of [
	{
		name: 'Error',
		value: new Error('native execution failed'),
		message: 'native execution failed',
	},
	{
		name: 'object',
		value: { message: 'native execution failed', code: 'APP_DENIED' },
		message: 'native execution failed',
	},
	{ name: 'string', value: 'native execution failed', message: 'native execution failed' },
	{ name: 'undefined', value: undefined, message: undefined },
])
	test(`native execute ${rejection.name} rejection has a readable coded error`, async () => {
		const queue = deliveryQueue({
			storage: memoryAdapter(),
			scope: `reject-${rejection.name}`,
			online: () => true,
			ledger: <T>(action: () => Promise<T>) => action(),
			execute: async () => {
				throw rejection.value
			},
		})
		queue.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		try {
			const reply = queue.enqueue('write', 'reconnectOutcomes:write', {})
			const result = observe(reply)
			await reply.stored
			await expect.poll(() => result.status).toBe('rejected')
			expect(result.error).toBeInstanceOf(Error)
			expect(result.error).toHaveProperty('code', expect.any(String))
			if (rejection.message) expect(result.error?.message).toBe(rejection.message)
			else {
				expect(result.error?.message).toBeTruthy()
				expect(result.error?.message).not.toBe('undefined')
			}
			if (rejection.name === 'object') expect(result.error).toHaveProperty('code', 'APP_DENIED')
		} finally {
			await queue.close()
		}
	})

// One durable adapter: the peer reads the same outbox contract every adapter implements.
for (const sdk of ['simple'] as const)
	for (const kind of ['indexeddb'] as const)
		for (const outcome of ['success', 'rejection'] as const)
			test(`${sdk} ${kind}: closed queue preserves delayed native ${outcome} after peer retirement`, async () => {
				const f = await setup(sdk)
				const storage = await testStorage(kind)
				let executions = 0,
					presented = 0
				const config = {
					storage: storage.store,
					scope: 'closed-terminal-before-reply',
					online: () => true,
					ledger: <T>(action: () => Promise<T>) => action(),
					retryMs: 100000,
				}
				const definition: DeliveryDefinition = {
					targets: new Set(['rows']),
					activate: (_args, _id, answer) => answer(),
					landed: async () => true,
					confirmed() {
						presented++
					},
				}
				const queue = deliveryQueue({
					...config,
					execute: () => {
						executions++
						return f.net.client.mutation(mutation, { label: 'closed-native' })
					},
				})
				queue.register('write', definition)
				let peer: ReturnType<typeof deliveryQueue> | undefined
				try {
					const reply = queue.enqueue('write', 'reconnectOutcomes:write', {})
					const result = observe(reply)
					await reply.stored
					await expect.poll(() => f.net.mutations().length).toBe(1)
					if (outcome === 'success') f.apply()
					await queue.close()
					expect(result.status).toBe('pending')
					await storage.store.outbox!(config.scope, (state) => {
						for (const entry of state.entries) entry.leaseUntil = 0
					})
					peer = deliveryQueue({
						...config,
						execute: async () => {
							throw new Error('A landed peer command must not be resent')
						},
					})
					peer.register('write', definition)
					await peer.retry()
					expect(
						await storage.store.outbox!(config.scope, (state) =>
							state.entries.filter((row) => !row.settled),
						),
					).toEqual([])
					await settle()
					expect(result.status).toBe('pending')
					if (outcome === 'success') f.net.resolveMutation()
					else f.net.rejectMutation()
					f.answer()
					await expect
						.poll(() => result.status)
						.toBe(outcome === 'success' ? 'resolved' : 'rejected')
					if (outcome === 'rejection')
						expect(result.error).toMatchObject({
							code: 'WRITE_FAILED',
							message: expect.stringContaining('rejected'),
						})
					expect(executions).toBe(1)
					expect(f.net.mutations()).toHaveLength(1)
					expect(presented).toBe(0)
					expect(queue.state().pendingCount).toBe(0)
					if (outcome === 'success') expect([...f.applied.values()]).toEqual([1])
				} finally {
					await queue.close()
					await peer?.close()
					await f.kit.close()
					await f.net.client.close()
					await storage.cleanup()
				}
			})

// Native close is wrapped the same way on both SDKs; one SDK per terminal.
for (const [sdk, terminal] of [
	['simple', 'native'],
	['react', 'kit'],
] as const)
	for (const retirement of ['none', 'unobserved', 'observed'] as const)
		test(`${sdk}: ${terminal} close settles a sent caller after ${retirement} retirement`, async () => {
			const f = await setup(sdk)
			try {
				const reply = f.rows.mutations.write({ label: 'terminal' })
				const outcome = observe(reply)
				await reply.stored
				await expect.poll(() => f.net.mutations().length).toBe(1)
				f.apply()
				if (retirement !== 'none') {
					await f.adapter.outbox!('A', (state) => {
						state.entries = []
					})
					if (retirement === 'observed') {
						void f.rows.utils.flushWrites().catch(() => {})
						await settle()
					}
				}
				expect(outcome.status).toBe('pending')
				if (terminal === 'native') await f.net.client.close()
				else await f.kit.close()
				await expect.poll(() => outcome.status).toBe('rejected')
				expect(outcome.error).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
				expect([...f.applied.values()]).toEqual([1])
			} finally {
				await f.kit.close()
				await f.net.client.close()
			}
		})

for (const sdk of ['simple'] as const)
	test(`${sdk}: public kit close settles an unsent stored caller`, async () => {
		const f = await setup(sdk)
		try {
			f.net.disconnect()
			const reply = f.rows.mutations.write({ label: 'offline' })
			const outcome = observe(reply)
			await reply.stored
			await f.kit.close()
			await expect.poll(() => outcome.status).toBe('rejected')
			expect(outcome.error).toMatchObject({ code: 'WRITE_STORED_ON_CLOSE' })
			expect(await f.adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
		} finally {
			await f.kit.close()
			await f.net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk}: native close settles an offline stored caller`, async () => {
		const f = await setup(sdk)
		try {
			f.net.disconnect()
			const reply = f.rows.mutations.write({ label: 'offline' })
			const outcome = observe(reply)
			await reply.stored
			await f.net.client.close()
			await expect.poll(() => outcome.status).toBe('rejected')
			expect(outcome.error).toMatchObject({ code: 'WRITE_STORED_ON_CLOSE' })
		} finally {
			await f.kit.close()
			await f.net.client.close()
		}
	})

for (const sdk of ['simple'] as const)
	for (const state of ['unsent', 'sent', 'scope-replaced'] as const)
		test(`${sdk}: native close settles retained ${state} caller`, async () => {
			const f = await setup(sdk)
			try {
				if (state !== 'sent') f.net.disconnect()
				const reply = f.rows.mutations.write({ label: state })
				const outcome = observe(reply)
				await reply.stored
				if (state === 'sent') await expect.poll(() => f.net.mutations().length).toBe(1)
				await f.kit.setScope(state === 'scope-replaced' ? 'B' : null)
				await f.net.client.close()
				await settle()
				expect(outcome.status).toBe('rejected')
				expect(outcome.error).toMatchObject({
					code: state === 'sent' ? 'WRITE_OUTCOME_UNKNOWN' : 'WRITE_STORED_ON_CLOSE',
				})
			} finally {
				await f.kit.close()
				await f.net.client.close()
			}
		})
