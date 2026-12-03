// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import type { Value } from 'convex/values'
import type { SyncPersistence } from '../src/sync'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (cause: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const definition = (landed: () => Promise<boolean>): DeliveryDefinition => ({
	targets: new Set(['rows']),
	activate: (_args, _id, answer) => answer(),
	landed,
	confirmed() {},
})
for (const kind of storageKinds)
	for (const ledger of [false, true])
		for (const offline of [false, true])
			test(`${kind}: ledger=${ledger} offline=${offline}: double takeover never applies an obsolete rejection to a peer attempt`, async () => {
				const storage = await testStorage(kind),
					first = deferred<Value>(),
					peerCall = deferred<Value>()
				let online = true,
					calls = 0,
					outcome: Value = 'pending',
					outcomeCode: string | undefined,
					lastSeq = 0
				const effects: number[] = [],
					attempts: number[] = []
				const config = {
					storage: storage.store,
					scope: 'takeover',
					serverLedger: ledger,
					online: () => online,
					ledger: <T>(f: () => Promise<T>) => f(),
					retryMs: 100000,
				}
				const apply = (seq: number) => {
					if (!ledger || seq > lastSeq) {
						effects.push(seq)
						lastSeq = seq
					}
					return `result-${seq}`
				}
				const a = deliveryQueue({
					...config,
					execute: async (_ref, args) => {
						calls++
						const seq = Number(args.id)
						attempts.push(seq)
						return calls === 1 ? first.promise : apply(seq)
					},
				})
				const b = deliveryQueue({
					...config,
					execute: async (_ref, args) => {
						attempts.push(Number(args.id))
						await peerCall.promise
						return apply(Number(args.id))
					},
				})
				a.register(
					'write',
					definition(async () => false),
				)
				b.register(
					'write',
					definition(async () => false),
				)
				await a.flush()
				await b.flush()
				void a.enqueue('write', 'x:write', { id: 1 }).then(
					(value) => {
						outcome = value
					},
					(error) => {
						outcome = error.message
						outcomeCode = error.code
					},
				)
				await expect.poll(() => attempts.length).toBe(1)
				const id = a.state().pending[0].id
				const expire = () =>
					storage.store.outbox!('takeover', (state) => {
						for (const row of state.entries) row.leaseUntil = 0
					})
				await expire()
				let peer: Promise<void>
				if (ledger) peer = b.retry()
				else {
					await b.retry()
					await b.retryWrite(id)
					peer = b.flush()
				}
				void peer.catch(() => {})
				await expect.poll(() => attempts.length).toBe(2)
				online = !offline
				first.reject(new Error('obsolete rejection'))
				for (let n = 0; n < 12; n++) await tick()
				expect(outcome).toBe('pending')
				online = true
				await expire()
				const reclaimed = a.retry()
				void reclaimed.catch(() => {})
				if (ledger) {
					await expect.poll(() => outcome).toBe('result-1')
					await reclaimed
					expect(a.state().failed).toEqual([])
					expect(await a.enqueue('write', 'x:write', { id: 2 })).toBe('result-2')
					peerCall.resolve(null)
					await peer
					expect(effects).toEqual([1, 2])
					expect(attempts).toEqual([1, 1, 1, 2])
				} else {
					await reclaimed
					expect(outcome).toBe('pending')
					expect(a.state().pending.map((row) => row.status)).toEqual(['uncertain'])
					expect(attempts).toEqual([1, 1])
					peerCall.resolve(null)
					await peer
					await a.retry()
					expect(outcomeCode).toBe('WRITE_OUTCOME_UNKNOWN')
					expect(a.state().failed).toEqual([])
				}
				await a.close()
				await b.close()
				await storage.cleanup()
			})
for (const kind of storageKinds)
	for (const ledger of [false, true])
		for (const terminal of ['ack', 'discard'] as const)
			for (const nativeOutcome of ['success', 'rejection'] as const)
				test(`${kind}: ledger=${ledger}: peer ${terminal} advances delivery while preserving late native ${nativeOutcome}`, async () => {
					const storage = await testStorage(kind),
						oldCall = deferred<Value>()
					let calls = 0,
						outcome: Value = 'pending',
						outcomeCode: string | undefined,
						later: Value = 'pending',
						retryDone = false,
						flushDone = false
					const config = {
						storage: storage.store,
						scope: 'retired-wait',
						serverLedger: ledger,
						online: () => true,
						ledger: <T>(f: () => Promise<T>) => f(),
						retryMs: 100000,
					}
					const a = deliveryQueue({
						...config,
						execute: async () => (++calls === 1 ? oldCall.promise : 'later'),
					})
					const b = deliveryQueue({ ...config, execute: async () => 'peer' })
					a.register(
						'write',
						definition(async () => true),
					)
					b.register(
						'write',
						definition(async () => true),
					)
					await a.flush()
					await b.flush()
					void a.enqueue('write', 'x:write', {}).then(
						(value) => {
							outcome = value
						},
						(error) => {
							outcome = error.message
							outcomeCode = error.code
						},
					)
					await expect.poll(() => calls).toBe(1)
					const id = a.state().pending[0].id
					await storage.store.outbox!('retired-wait', (state) => {
						state.entries[0].leaseUntil = 0
					})
					if (terminal === 'ack') await b.retry()
					else await b.discardWrite(id)
					void a
						.retry()
						.then(() => {
							retryDone = true
						})
						.catch(() => {})
					void a
						.enqueue('write', 'x:write', {})
						.then((value) => {
							later = value
						})
						.catch(() => {})
					void a
						.flush()
						.then(() => {
							flushDone = true
						})
						.catch(() => {})
					try {
						await expect.poll(() => later).toBe('later')
						expect(outcome, 'retired delivery retains its unresolved native caller').toBe('pending')
						await expect.poll(() => retryDone && flushDone).toBe(true)
						expect(calls).toBe(2)
						expect(a.state().pending.map(({ id, status }) => ({ id, status }))).toEqual([
							{ id, status: 'confirming' },
						])
						expect(await storage.store.outbox!('retired-wait', (state) => state.entries)).toEqual(
							[],
						)
						if (nativeOutcome === 'success') oldCall.resolve('late original')
						else oldCall.reject(new Error('late original rejection'))
						await expect
							.poll(() => outcome)
							.toBe(nativeOutcome === 'success' ? 'late original' : 'late original rejection')
						if (nativeOutcome === 'rejection') expect(outcomeCode).toBe('WRITE_FAILED')
						expect(a.state().pending).toEqual([])
						expect(calls).toBe(2)
					} finally {
						oldCall.resolve('late original')
						await a.close()
						await b.close()
						await storage.cleanup()
					}
				})
for (const kind of storageKinds)
	for (const ledger of [false, true])
		test(`${kind}: ledger=${ledger}: an ambiguous offline rejection stays logical-pending until safely retried`, async () => {
			const storage = await testStorage(kind),
				call = deferred<Value>()
			let online = true,
				calls = 0,
				outcome: Value = 'pending'
			const q = deliveryQueue({
				storage: storage.store,
				scope: 'offline-attempt',
				serverLedger: ledger,
				online: () => online,
				ledger: (f) => f(),
				retryMs: 100000,
				execute: async () => (++calls === 1 ? call.promise : 'committed'),
			})
			q.register(
				'write',
				definition(async () => false),
			)
			await q.flush()
			void q.enqueue('write', 'x:write', {}).then(
				(value) => {
					outcome = value
				},
				(error) => {
					outcome = error.message
				},
			)
			await expect.poll(() => calls).toBe(1)
			online = false
			call.reject(new Error('ambiguous offline transport'))
			await expect.poll(() => q.state().pending[0]?.status).toBe('uncertain')
			expect(outcome).toBe('pending')
			online = true
			await q.retry()
			if (!ledger) {
				expect(calls).toBe(1)
				expect(outcome).toBe('pending')
				await q.retryWrite(q.state().pending[0].id)
			}
			await expect.poll(() => outcome).toBe('committed')
			expect(calls).toBe(2)
			expect(q.state().failed).toEqual([])
			await q.close()
			await storage.cleanup()
		})
for (const kind of storageKinds)
	test(`${kind}: late success of the older attempt interrupts the newer unresolved attempt`, async () => {
		const storage = await testStorage(kind),
			first = deferred<Value>(),
			second = deferred<Value>(),
			peer = deferred<Value>()
		let calls = 0,
			peerCalls = 0,
			outcome: Value = 'pending',
			later: Value = 'pending'
		const config = {
			storage: storage.store,
			scope: 'late-success',
			serverLedger: true,
			online: () => true,
			ledger: <T>(f: () => Promise<T>) => f(),
			retryMs: 100000,
		}
		const a = deliveryQueue({
			...config,
			execute: async () => {
				calls++
				return calls === 1 ? first.promise : calls === 2 ? second.promise : 'later'
			},
		})
		const b = deliveryQueue({
			...config,
			execute: async () => {
				peerCalls++
				return peer.promise
			},
		})
		a.register(
			'write',
			definition(async () => false),
		)
		b.register(
			'write',
			definition(async () => false),
		)
		await a.flush()
		await b.flush()
		void a
			.enqueue('write', 'x:write', {})
			.then((value) => {
				outcome = value
			})
			.catch(() => {})
		const expire = () =>
			storage.store.outbox!('late-success', (state) => {
				for (const row of state.entries) row.leaseUntil = 0
			})
		try {
			await expect.poll(() => calls).toBe(1)
			await expire()
			void b.retry().catch(() => {})
			await expect.poll(() => peerCalls).toBe(1)
			await expire()
			void a.retry().catch(() => {})
			await expect.poll(() => calls).toBe(2)
			first.resolve('original success')
			void a
				.enqueue('write', 'x:write', {})
				.then((value) => {
					later = value
				})
				.catch(() => {})
			let flushed = false
			void a
				.flush()
				.then(() => {
					flushed = true
				})
				.catch(() => {})
			await expect.poll(() => outcome).toBe('original success')
			await expect.poll(() => later).toBe('later')
			await expect.poll(() => flushed).toBe(true)
			expect(calls).toBe(3)
		} finally {
			second.resolve('newer success')
			peer.resolve('peer success')
			await a.close()
			await b.close()
			await storage.cleanup()
		}
	})
for (const kind of storageKinds)
	test(`${kind}: close interrupts delivery without cancelling already accepted durable admission`, async () => {
		const storage = await testStorage(kind),
			entered = deferred<void>(),
			release = deferred<void>()
		let pause = false,
			calls = 0
		const adapter: SyncPersistence = {
			...storage.store,
			async outbox(scope, change, select) {
				if (pause) {
					pause = false
					entered.resolve()
					await release.promise
				}
				return storage.store.outbox!(scope, change, select)
			},
		}
		const q = deliveryQueue({
			storage: adapter,
			callerOwner: adapter,
			scope: 'close-admission',
			online: () => true,
			ledger: (f) => f(),
			execute: async () => {
				calls++
				return null
			},
		})
		q.register(
			'write',
			definition(async () => false),
		)
		await q.flush()
		pause = true
		const reply = q.enqueue('write', 'x:write', {})
		let outcome = 'pending'
		void reply.then(
			(value) => {
				outcome = String(value)
			},
			(e) => {
				outcome = e.message
			},
		)
		await entered.promise
		const closing = q.close()
		release.resolve()
		await closing
		expect(outcome).toBe('pending')
		const entries = await storage.store.outbox!('close-admission', (s) => s.entries)
		expect(entries).toHaveLength(1)
		expect(entries[0]).toMatchObject({ delivery: 'queued' })
		expect(calls).toBe(0)
		const reopened = deliveryQueue({
			storage: adapter,
			callerOwner: adapter,
			scope: 'close-admission',
			online: () => true,
			ledger: (f) => f(),
			execute: async () => {
				calls++
				return 'native-result'
			},
		})
		reopened.register(
			'write',
			definition(async () => false),
		)
		await reopened.flush()
		expect(await reply).toBe('native-result')
		expect(calls).toBe(1)
		expect(await storage.store.outbox!('close-admission', (s) => s.entries)).toHaveLength(0)
		await reopened.close()
		await storage.cleanup()
	})

for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const success of [false, true])
			for (const reopen of [false, true])
				test(`${kind}: ledger=${serverLedger} native success=${success} survives close reopen=${reopen}`, async () => {
					const storage = await testStorage(kind),
						native = deferred<Value>(),
						callerOwner = {}
					let calls = 0,
						outcome = 'pending',
						presented = 0
					const config = {
						storage: storage.store,
						callerOwner,
						scope: 'native-close',
						serverLedger,
						online: () => true,
						ledger: <T>(f: () => Promise<T>) => f(),
						execute: async () => {
							calls++
							return native.promise
						},
					}
					const first = deliveryQueue(config)
					first.register('write', {
						...definition(async () => false),
						confirmed() {
							presented++
						},
					})
					await first.flush()
					const reply = first.enqueue('write', 'x:write', {})
					void reply.then(
						(value) => {
							outcome = String(value)
						},
						(cause) => {
							outcome = String(cause)
						},
					)
					await expect.poll(() => calls).toBe(1)
					await first.close()
					expect(outcome).toBe('pending')
					let replacement: ReturnType<typeof deliveryQueue> | undefined
					if (reopen) {
						replacement = deliveryQueue(config)
						replacement.register(
							'write',
							definition(async () => false),
						)
						await replacement.prepare()
						await new Promise<void>((resolve) => setTimeout(resolve, 20))
						expect(calls).toBe(1)
						expect(outcome).toBe('pending')
					}
					const rejected = new Error('actual native rejection')
					if (success) native.resolve('actual native result')
					else native.reject(rejected)
					if (success) await expect(reply).resolves.toBe('actual native result')
					else await expect(reply).rejects.toBe(rejected)
					await replacement?.flush()
					expect(calls).toBe(1)
					expect(presented).toBe(0)
					expect(
						await storage.store.outbox!('native-close', (state) => state.entries),
					).toHaveLength(0)
					await replacement?.close()
					await storage.cleanup()
				})
