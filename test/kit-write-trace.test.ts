// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createWriteTrace, memoryAdapter, kitCollection, type KitClient } from '../src/sync'
import { makeFunctionReference } from 'convex/server'
import { deliveryQueue } from '../src/sync/delivery'

const pump = () => new Promise<void>((resolve) => setImmediate(resolve))
async function until(predicate: () => boolean) {
	for (let tick = 0; tick < 100 && !predicate(); tick++) await pump()
	expect(predicate()).toBe(true)
}

test('dump retains an outstanding caller after its durable row is removed and releases it on settlement', async () => {
	const trace = createWriteTrace(),
		storage = memoryAdapter(),
		rawClient = {}
	let resolve!: (value: string) => void
	let calls = 0
	const native = new Promise<string>((yes) => {
		resolve = yes
	})
	const queue = deliveryQueue({
		storage,
		scope: 'trace',
		trace,
		traceClient: rawClient,
		retainOutcomes: true,
		online: () => true,
		ledger: (action) => action(),
		execute: () => {
			calls++
			return native
		},
	})
	queue.register('write', {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	})
	const reply = queue.enqueue('write', 'trace:write', { secret: 'DO-NOT-TRACE' })
	await reply.stored
	await until(() => calls === 1)
	try {
		const before = await trace.dump()
		expect(before).toHaveLength(1)
		expect(before[0]).toMatchObject({
			durableStatus: 'sent',
			attempts: [{ native: { support: 'unsupported' } }],
		})
		await storage.outbox!('trace', (state) => {
			state.entries = []
		})
		await queue.purge()
		expect(queue.state().pendingCount).toBe(0)
		const after = await trace.dump()
		expect(after).toHaveLength(1)
		expect(after[0]).toMatchObject({
			id: before[0].id,
			durableStatus: 'missing',
			callerStatus: 'pending',
		})
		expect(JSON.stringify(after)).not.toContain('DO-NOT-TRACE')
		resolve('DO-NOT-TRACE-RESULT')
		await expect(reply).resolves.toBe('DO-NOT-TRACE-RESULT')
		expect(await trace.dump()).toEqual([])
	} finally {
		resolve('done')
		await queue.close()
		trace.clear()
	}
})

for (const sdkProperty of ['sync', 'client'] as const) {
	test(`dump correlates exact native attempts for the ${sdkProperty} SDK shape and reads fresh statuses`, async () => {
		const trace = createWriteTrace(),
			storage = memoryAdapter()
		const requests = new Map<
			number,
			{ message: { type: string; requestId: number; udfPath: string }; status: { status: string } }
		>()
		const base = { nextRequestId: 41, requestManager: { inflightRequests: requests } }
		let generation = 3,
			resolve!: (value: string) => void
		const native = new Promise<string>((yes) => {
			resolve = yes
		})
		const rawClient = {
			[sdkProperty]: base,
			connectionState: () => ({ connectionCount: generation }),
		}
		const queue = deliveryQueue({
			storage,
			scope: 'native-trace',
			trace,
			traceClient: rawClient,
			online: () => true,
			ledger: (action) => action(),
			execute: () => {
				const id = base.nextRequestId++
				requests.set(id, {
					message: { type: 'Mutation', requestId: id, udfPath: 'trace:write' },
					status: { status: 'Requested' },
				})
				return native
			},
		})
		queue.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		const reply = queue.enqueue('write', 'trace:write', {})
		await reply.stored
		await until(() => requests.size === 1)
		try {
			expect((await trace.dump())[0]).toMatchObject({
				clientId: 1,
				socketGenerationAtIssue: 3,
				socketGeneration: 3,
				attempts: [{ native: { support: 'supported', requestId: 41, status: 'Requested' } }],
			})
			generation = 4
			requests.get(41)!.status.status = 'Completed'
			await storage.outbox!('native-trace', (state) => {
				state.entries[0].settled = { at: 1, result: 'PRIVATE' }
			})
			expect((await trace.dump())[0]).toMatchObject({
				durableStatus: 'settled',
				socketGeneration: 4,
				attempts: [{ native: { requestId: 41, status: 'Completed' } }],
			})
			requests.delete(41)
			expect((await trace.dump())[0].attempts[0].native).toEqual({
				support: 'supported',
				requestId: 41,
				status: 'missing',
			})
			trace.clear()
			expect(await trace.dump()).toEqual([])
		} finally {
			resolve('done')
			await reply
			await queue.close()
		}
	})
}

test('disabled tracing never reads diagnostic client fields', async () => {
	let probes = 0
	const rawClient = {
		get sync() {
			probes++
			throw new Error('must not probe')
		},
		connectionState() {
			probes++
			throw new Error('must not probe')
		},
	}
	const queue = deliveryQueue({
		storage: memoryAdapter(),
		scope: 'off',
		traceClient: rawClient,
		online: () => true,
		ledger: (action) => action(),
		execute: async () => 'done',
	})
	queue.register('write', {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	})
	try {
		await expect(queue.enqueue('write', 'trace:write', {})).resolves.toBe('done')
		expect(probes).toBe(0)
	} finally {
		await queue.close()
	}
})

test('unsupported or hostile SDK shapes cannot change native caller outcomes', async () => {
	const trace = createWriteTrace(),
		storage = memoryAdapter()
	const request = {
		get message() {
			throw new Error('SDK shape changed')
		},
	}
	const base = {
		nextRequestId: 0,
		requestManager: { inflightRequests: new Map<number, object>() },
	}
	const queue = deliveryQueue({
		storage,
		scope: 'hostile',
		trace,
		traceClient: { sync: base },
		online: () => true,
		ledger: (action) => action(),
		execute: async () => {
			base.requestManager.inflightRequests.set(base.nextRequestId++, request)
			return 'real outcome'
		},
	})
	queue.register('write', {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	})
	try {
		await expect(queue.enqueue('write', 'trace:write', {})).resolves.toBe('real outcome')
	} finally {
		await queue.close()
		trace.clear()
	}
})

test('KitOptions.writes.trace binds raw adapter reads without replay or outbox changes', async () => {
	const trace = createWriteTrace(),
		storage = memoryAdapter()
	let receive!: (rows: { _id: string }[]) => void,
		resolve!: (value: null) => void,
		calls = 0
	const native = new Promise<null>((yes) => {
		resolve = yes
	})
	const client: KitClient = {
		onUpdate(_ref, _args, yes) {
			receive = yes
			return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
		},
		// SAFETY: this fixture only declares trace:write, whose typed result is null.
		mutation: (() => {
			calls++
			return native
		}) as NonNullable<KitClient['mutation']>,
	}
	const collection = kitCollection({
		id: 'trace-kit',
		scope: 'trace-kit',
		auth: false,
		client,
		adapter: storage,
		writes: { trace },
		query: makeFunctionReference<'query', {}, { _id: string }[]>('trace:list'),
		mutations: { write: makeFunctionReference<'mutation', {}, null>('trace:write') },
	})
	void collection.preload()
	receive([])
	await collection.utils.awaitSync()
	const reply = collection.mutations.write()
	await until(() => calls === 1)
	try {
		const before = await storage.outbox!('trace-kit', (state) => JSON.stringify(state))
		expect((await trace.dump())[0]).toMatchObject({
			durableStatus: 'sent',
			clientId: 1,
			attempts: [{ native: { support: 'unsupported' } }],
		})
		expect(await storage.outbox!('trace-kit', (state) => JSON.stringify(state))).toBe(before)
		expect(calls).toBe(1)
		resolve(null)
		await reply
		expect(await trace.dump()).toEqual([])
	} finally {
		resolve(null)
		await collection.utils.close()
		trace.clear()
	}
})

for (const scenario of ['wrong-function', 'reentrant-request', 'deferred-request'] as const) {
	test(`${scenario} stays unsupported rather than attributing another native request`, async () => {
		const trace = createWriteTrace(),
			storage = memoryAdapter()
		const requests = new Map<number, object>()
		const base = { nextRequestId: 0, requestManager: { inflightRequests: requests } }
		let resolve!: (value: null) => void,
			called = false
		const native = new Promise<null>((yes) => {
			resolve = yes
		})
		const queue = deliveryQueue({
			storage,
			scope: scenario,
			trace,
			traceClient: { sync: base },
			online: () => true,
			ledger: (action) => action(),
			execute: () => {
				called = true
				const register = () => {
					const id = base.nextRequestId++
					requests.set(id, {
						message: {
							type: 'Mutation',
							requestId: id,
							udfPath: scenario === 'wrong-function' ? 'other:write' : 'trace:write',
						},
						status: { status: 'Requested' },
					})
				}
				if (scenario === 'deferred-request') queueMicrotask(register)
				else {
					register()
					if (scenario === 'reentrant-request') register()
				}
				return native
			},
		})
		queue.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		const reply = queue.enqueue('write', 'trace:write', {})
		await reply.stored
		await until(() => called)
		try {
			expect((await trace.dump())[0].attempts[0].native).toEqual({ support: 'unsupported' })
		} finally {
			resolve(null)
			await reply
			await queue.close()
			trace.clear()
		}
	})
}

test('a rejected caller releases trace metadata even while the durable failure remains', async () => {
	const trace = createWriteTrace(),
		storage = memoryAdapter()
	const queue = deliveryQueue({
		storage,
		scope: 'reject-trace',
		trace,
		traceClient: {},
		online: () => true,
		ledger: (action) => action(),
		execute: async () => {
			throw new Error('private failure')
		},
	})
	queue.register('write', {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	})
	try {
		await expect(queue.enqueue('write', 'trace:write', {})).rejects.toThrow('private failure')
		expect(await trace.dump()).toEqual([])
	} finally {
		await queue.close()
		trace.clear()
	}
})
