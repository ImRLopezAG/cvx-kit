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

test('an issued ledger duplicate with no original native call rejects unknown instead of hanging', async () => {
	let calls = 0
	const outcome: Observed = {}
	const q = deliveryQueue({
		storage: memoryAdapter(),
		scope: 'ack-only',
		retainOutcomes: true,
		serverLedger: true,
		online: () => true,
		ledger: (action) => action(),
		execute: async (_ref, args) => {
			calls++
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
		for (let tick = 0; tick < 100; tick++) await pump()
		expect(outcome.error).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
		expect(calls).toBe(1)
	} finally {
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
