// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { ConvexError, type Value } from 'convex/values'
import { memoryAdapter, type SyncPersistence } from '../src/sync'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'

const pump = () => new Promise<void>((resolve) => setImmediate(resolve))
async function until(predicate: () => boolean) {
	for (let tick = 0; tick < 400 && !predicate(); tick++) await pump()
	expect(predicate()).toBe(true)
}
function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((yes) => {
		resolve = yes
	})
	return { promise, resolve }
}
function definition(): DeliveryDefinition {
	return {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	}
}
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Decode the actual delivery argument envelope before constructing a wire acknowledgement. */
function acknowledge(envelope: unknown): never {
	if (
		!envelope ||
		typeof envelope !== 'object' ||
		!('clientId' in envelope) ||
		typeof envelope.clientId !== 'string' ||
		!('seq' in envelope) ||
		typeof envelope.seq !== 'number'
	)
		throw new Error('Missing ledger envelope')
	throw new ConvexError({
		_sync: 'already-applied',
		clientId: envelope.clientId,
		seq: envelope.seq,
	})
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
interface Observed {
	value?: Value
	error?: unknown
}

test('a peer outcome observer cannot lose native success or throw an unhandled rejection', async () => {
	const storage = memoryAdapter(),
		callerOwner = {},
		native = deferred<string>()
	let calls = 0,
		notifications = 0
	const config = {
		storage,
		callerOwner,
		scope: 'throwing-peer',
		online: () => true,
		ledger: <T>(action: () => Promise<T>) => action(),
		execute: () => {
			calls++
			return native.promise
		},
	}
	const a = deliveryQueue(config)
	a.register('write', definition())
	await a.flush()
	const reply = a.enqueue('write', 'hazards:write', {})
	await reply.stored
	await until(() => calls === 1)
	const b = deliveryQueue({ ...config, online: () => false })
	b.register('write', definition())
	await b.flush()
	await b.prepare()
	expect(b.hasCallers()).toBe(true)
	await b.purge()
	for (let tick = 0; tick < 10; tick++) await pump()
	const unsubscribe = b.subscribe(() => {
		notifications++
		throw new Error('peer notification failed')
	})
	try {
		native.resolve('real success')
		await expect(reply).resolves.toBe('real success')
		await until(() => notifications > 0)
		for (let tick = 0; tick < 10; tick++) await pump()
		expect(a.state().error).toMatchObject({
			code: 'SYNC_FAILED',
			message: 'peer notification failed',
		})
	} finally {
		unsubscribe()
		await a.close()
		await b.close()
	}
})

for (const lifecycle of ['active', 'closed'] as const)
	test(`an issued ledger duplicate with no original native call rejects unknown while ${lifecycle}`, async () => {
		let calls = 0
		const outcome: Observed = {},
			storage = memoryAdapter(),
			native = deferred<void>()
		const q = deliveryQueue({
			storage,
			scope: 'ack-only',
			retainOutcomes: true,
			serverLedger: true,
			online: () => true,
			ledger: (action) => action(),
			execute: async (_ref, args) => {
				calls++
				await native.promise
				return acknowledge(args._sync)
			},
		})
		q.register('write', definition())
		try {
			await q.flush()
			const reply = q.enqueue('write', 'hazards:write', {})
			void reply.then(
				(value) => {
					outcome.value = value
				},
				(error) => {
					outcome.error = error
				},
			)
			await reply.stored
			await until(() => calls === 1)
			if (lifecycle === 'closed') await q.close()
			native.resolve()
			for (let tick = 0; tick < 100; tick++) await pump()
			expect(outcome.error).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
			expect(await storage.outbox!('ack-only', (state) => state.entries)).toEqual([])
			expect(calls).toBe(1)
		} finally {
			native.resolve()
			await q.close()
			q.closeStoredCallers()
		}
	})

for (const terminal of ['success', 'rejection'] as const)
	for (const timing of ['before ACK', 'during ACK pickup', 'after close'] as const)
		test(`a sole ledger ACK picks up peer ${terminal} stored ${timing}`, async () => {
			const storage = memoryAdapter(),
				native = deferred<void>(),
				pickup = deferred<void>(),
				outcome: Observed = {}
			let calls = 0,
				blockPickup = false,
				pickupWaiting = false,
				settlements = 0
			const scope = `peer-${terminal}-${timing}`
			const adapter: SyncPersistence = {
				...storage,
				async outbox(scope, change, select) {
					if (blockPickup) {
						blockPickup = false
						pickupWaiting = true
						await pickup.promise
					}
					return storage.outbox!(scope, change, select)
				},
			}
			const q = deliveryQueue({
				storage: adapter,
				scope,
				retainOutcomes: true,
				serverLedger: true,
				online: () => true,
				ledger: (action) => action(),
				execute: async (_ref, args) => {
					calls++
					await native.promise
					return acknowledge(args._sync)
				},
			})
			q.register('write', definition())
			try {
				await q.flush()
				const reply = q.enqueue('write', 'hazards:write', {})
				void reply.then(
					(value) => {
						settlements++
						outcome.value = value
					},
					(error) => {
						settlements++
						outcome.error = error
					},
				)
				await reply.stored
				await until(() => calls === 1)
				if (timing === 'after close') await q.close()
				if (timing === 'during ACK pickup') {
					blockPickup = true
					native.resolve()
					await until(() => pickupWaiting)
					expect(outcome).toEqual({})
				}
				await storage.outbox!(scope, (state) => {
					const row = state.entries[0]!
					if (terminal === 'success')
						row.settled = { at: Date.now(), result: JSON.stringify('real-peer-result') }
					else {
						state.entries = state.entries.filter((entry) => entry.id !== row.id)
						state.failed.push({
							id: row.id,
							name: row.name,
							args: row.args,
							createdAt: row.createdAt,
							failedAt: Date.now(),
							message: 'real peer refusal',
							issuedBy: row.issuedBy,
							settled: {
								at: Date.now(),
								error: {
									code: 'PEER_REJECTED',
									message: 'real peer refusal',
									data: JSON.stringify({ reason: 'denied' }),
								},
							},
						})
					}
					delete row.owner
					delete row.leaseUntil
				})
				native.resolve()
				pickup.resolve()
				await until(() => settlements === 1)
				if (terminal === 'success') expect(outcome).toEqual({ value: 'real-peer-result' })
				else
					expect(outcome.error).toMatchObject({
						code: 'PEER_REJECTED',
						message: 'real peer refusal',
						data: { reason: 'denied' },
					})
				for (let tick = 0; tick < 10; tick++) await pump()
				expect(settlements).toBe(1)
				expect(calls).toBe(1)
			} finally {
				native.resolve()
				pickup.resolve()
				await q.close()
				q.closeStoredCallers()
			}
		})

test('a recovered ledger duplicate preserves an original pending native result', async () => {
	const storage = memoryAdapter(),
		callerOwner = {},
		native = deferred<string>()
	let calls = 0
	const config = {
		storage,
		callerOwner,
		scope: 'ack-with-original',
		retainOutcomes: true,
		serverLedger: true,
		online: () => true,
		ledger: <T>(action: () => Promise<T>) => action(),
	}
	const a = deliveryQueue({
		...config,
		execute: () => {
			calls++
			return native.promise
		},
	})
	a.register('write', definition())
	await a.flush()
	const reply = a.enqueue('write', 'hazards:write', {})
	const outcome: Observed = {}
	void reply.then(
		(value) => {
			outcome.value = value
		},
		(error) => {
			outcome.error = error
		},
	)
	await reply.stored
	await until(() => calls === 1)
	await a.close()
	// Model a peer's persisted attempt before reopening this caller owner. The
	// original SDK call remains genuinely unresolved throughout recovery.
	await storage.outbox!('ack-with-original', (state) => {
		Object.assign(state.entries[0], {
			owner: 'peer',
			sentBy: 'peer',
			sentAttempt: 'peer-attempt',
			leaseUntil: 0,
		})
	})
	const b = deliveryQueue({
		...config,
		execute: async (_ref, args) => {
			calls++
			return acknowledge(args._sync)
		},
	})
	b.register('write', definition())
	try {
		await until(() => calls === 2)
		for (let tick = 0; tick < 40; tick++) await pump()
		expect(outcome).toEqual({})
		expect(b.state().pendingCount).toBeGreaterThan(0)
		expect(b.state().pending).toHaveLength(1)
		native.resolve('original real result')
		await expect(reply).resolves.toBe('original real result')
		expect(calls).toBe(2)
	} finally {
		native.resolve('cleanup')
		await a.close()
		await b.purge()
		await b.close()
	}
})

for (const terminal of ['purge', 'close', 'retired close'] as const)
	test(`late closed native repair storage failure clears retry timer on ${terminal}`, async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		const storage = memoryAdapter(),
			native = deferred<string>()
		let fail = false,
			failures = 0,
			calls = 0
		const adapter: SyncPersistence = {
			...storage,
			async outbox(scope, change, select) {
				if (fail) {
					failures++
					throw new Error('repair storage unavailable')
				}
				return storage.outbox!(scope, change, select)
			},
		}
		const q = deliveryQueue({
			storage: adapter,
			scope: `repair-${terminal}`,
			online: () => true,
			ledger: (action) => action(),
			execute: () => {
				calls++
				return native.promise
			},
			retryMs: 100000,
		})
		q.register('write', definition())
		try {
			await q.flush()
			const reply = q.enqueue('write', 'hazards:write', {})
			await reply.stored
			await until(() => calls === 1)
			await q.close()
			fail = true
			native.resolve('actual late result')
			await expect(reply).resolves.toBe('actual late result')
			await until(() => failures > 0)
			for (let tick = 0; tick < 10; tick++) await pump()
			expect(vi.getTimerCount()).toBeGreaterThan(0)
			fail = false
			if (terminal === 'purge') await q.purge()
			else if (terminal === 'close') await q.close()
			else await q.close(new Error('scope retired'))
			expect(vi.getTimerCount()).toBe(0)
			await vi.advanceTimersByTimeAsync(200000)
			expect(calls).toBe(1)
		} finally {
			fail = false
			native.resolve('cleanup')
			await q.purge()
			await q.close()
			vi.clearAllTimers()
			vi.useRealTimers()
		}
	})

// null, a falsy non-null value, and a structured value.
for (const result of [null, 0, { exact: [1, 'two'] }])
	test(`a matching ledger ACK returns its exact retained result ${JSON.stringify(result)}`, async () => {
		const q = deliveryQueue({
			storage: memoryAdapter(),
			scope: 'ack-result',
			retainOutcomes: true,
			serverLedger: true,
			online: () => true,
			ledger: (action) => action(),
			execute: async (_ref, args) => {
				// SAFETY: serverLedger constructed the envelope for this fixture.
				const engine = args._sync as { clientId: string; seq: number }
				throw new ConvexError({
					_sync: 'already-applied',
					...engine,
					result,
				})
			},
		})
		q.register('write', definition())
		try {
			await q.flush()
			await expect(q.enqueue('write', 'hazards:write', {})).resolves.toEqual(result)
		} finally {
			await q.close()
			q.closeStoredCallers()
		}
	})

test('opening a queue removes stale unknown records without resending them', async () => {
	const storage = memoryAdapter()
	await storage.outbox!('stale-unknown', (state) => {
		const row = {
			id: 'old',
			name: 'hazards:write',
			args: '{}',
			fingerprint: 'write',
			createdAt: Date.now(),
			issuedBy: 'previous-page',
			settled: { at: Date.now(), unknown: true },
			collectionId: 'write',
			targets: ['rows'],
			delivery: 'sent',
			sentBy: 'previous-page',
			engine: { clientId: 'old', seq: 1 },
		}
		state.entries.push(row)
	})
	const execute = vi.fn(async () => 'must not send')
	const q = deliveryQueue({
		storage,
		scope: 'stale-unknown',
		serverLedger: true,
		online: () => true,
		ledger: (action) => action(),
		execute,
	})
	q.register('write', definition())
	try {
		await q.flush()
		expect(await storage.outbox!('stale-unknown', (state) => state.entries)).toEqual([])
		expect(execute).not.toHaveBeenCalled()
	} finally {
		await q.close()
	}
})

for (const mismatch of ['clientId', 'seq', 'ledger disabled'] as const)
	test(`an ACK with ${mismatch} cannot supply a successful typed result`, async () => {
		let cause: ConvexError<Value> | undefined
		const q = deliveryQueue({
			storage: memoryAdapter(),
			scope: 'ack-mismatch',
			retainOutcomes: true,
			serverLedger: mismatch !== 'ledger disabled',
			online: () => true,
			ledger: (action) => action(),
			execute: async (_ref, args) => {
				// SAFETY: only the fixture ledger may add this argument.
				const engine = args._sync as { clientId: string; seq: number } | undefined
				cause = new ConvexError({
					_sync: 'already-applied',
					clientId: mismatch === 'clientId' ? 'foreign' : (engine?.clientId ?? 'none'),
					seq: mismatch === 'seq' ? engine!.seq + 1 : (engine?.seq ?? 1),
					result: 'must not become success',
				})
				throw cause
			},
		})
		q.register('write', definition())
		try {
			await q.flush()
			const reply = q.enqueue('write', 'hazards:write', {})
			await expect(reply).rejects.toBeInstanceOf(ConvexError)
			expect(cause).toBeDefined()
		} finally {
			await q.close()
			q.closeStoredCallers()
		}
	})
