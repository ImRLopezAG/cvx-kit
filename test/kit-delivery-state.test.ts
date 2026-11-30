// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue, type DeliveryWrite, type DeliveryDefinition } from '../src/sync/delivery'
import type { SyncPersistence } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
function deferred<T>() {
	let resolve!: (v: T) => void
	const promise = new Promise<T>((yes) => {
		resolve = yes
	})
	return { promise, resolve }
}
const definition = (
	landed: DeliveryDefinition['landed'] = async () => false,
	targets = ['rows'],
): DeliveryDefinition => ({
	targets: new Set(targets),
	activate: (_a, _id, answer) => answer(),
	landed,
	confirmed() {},
})
for (const kind of storageKinds) {
	for (const action of ['purge', 'close', 'discard'] as const)
		test(`${kind}: subscriber ${action} before handoff prevents send`, async () => {
			const storage = await testStorage(kind)
			let calls = 0,
				notifications = 0,
				teardown: Promise<void> | undefined
			const q = deliveryQueue({
				storage: storage.store,
				scope: 'reentrant',
				online: () => true,
				execute: async () => {
					calls++
					return null
				},
				ledger: (f) => f(),
			})
			q.register('a', definition())
			await q.flush()
			q.subscribe(() => {
				const row = q.state().pending.find((w) => w.status === 'sent')
				if (row && ++notifications === 2)
					teardown = action === 'discard' ? q.discardWrite(row.id) : q[action]()
			})
			void q.enqueue('a', 'x:run', {}).catch(() => {})
			await expect.poll(() => teardown !== undefined).toBe(true)
			await teardown
			await q.flush()
			expect(calls).toBe(0)
			await q.close()
			await storage.cleanup()
		})
	for (const boundary of ['offline', 'hold'] as const)
		test(`${kind}: locally prepared call resumes after ${boundary}`, async () => {
			const storage = await testStorage(kind)
			let online = true,
				armed = true,
				calls = 0
			let q: ReturnType<typeof deliveryQueue>
			const adapter: SyncPersistence = {
				...storage.store,
				async outbox(scope, change, selection) {
					let sent = false
					const result = await storage.store.outbox!(
						scope,
						(state) => {
							// SAFETY: this fixture constructs every record and argument with this shape.
							const old = (state.entries[0] as DeliveryWrite | undefined)?.delivery
							const answer = change(state)
							sent =
								old === 'queued' &&
								// SAFETY: this fixture constructs every record and argument with this shape.
								(state.entries[0] as DeliveryWrite | undefined)?.delivery === 'sent'
							return answer
						},
						selection,
					)
					if (sent && armed) {
						armed = false
						if (boundary === 'offline') online = false
						else q.hold()
					}
					return result
				},
			}
			q = deliveryQueue({
				storage: adapter,
				scope: 'prepared',
				online: () => online,
				execute: async () => {
					calls++
					return null
				},
				ledger: (f) => f(),
			})
			q.register('a', definition())
			await q.flush()
			const answer = q.enqueue('a', 'x:run', {})
			await expect.poll(() => armed).toBe(false)
			online = true
			if (boundary === 'hold') await q.resume()
			else await q.retry()
			expect(calls).toBe(1)
			expect(await answer).toBe(null)
			await q.close()
			await storage.cleanup()
		})
	test(`${kind}: discard interrupts never-settling native wait`, async () => {
		const storage = await testStorage(kind),
			native = deferred<null>()
		let calls = 0
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'interrupt',
			online: () => true,
			execute: async () => (++calls === 1 ? native.promise : null),
			ledger: (f) => f(),
		})
		q.register('a', definition())
		q.register(
			'b',
			definition(async () => false, ['other']),
		)
		await q.flush()
		void q.enqueue('a', 'x:run', {}).catch(() => {})
		await expect.poll(() => calls).toBe(1)
		await q.discardWrite(q.state().pending[0].id)
		const answer = q.enqueue('b', 'x:run', {})
		try {
			await expect.poll(() => calls, { timeout: 500 }).toBe(2)
			expect(await answer).toBe(null)
			await q.flush()
		} finally {
			native.resolve(null)
			await q.close()
			await storage.cleanup()
		}
	})
	test(`${kind}: ledger uncertainty blocks disjoint sequences; discard permits a gap`, async () => {
		const storage = await testStorage(kind)
		let online = true,
			first = true
		const attempts: number[] = []
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'fifo',
			serverLedger: true,
			online: () => online,
			execute: async (_ref, args) => {
				// SAFETY: this fixture constructs every record and argument with this shape.
				const seq = (args._sync as { seq: number }).seq
				attempts.push(seq)
				if (first) {
					first = false
					online = false
					throw new Error('not committed')
				}
				return null
			},
			ledger: (f) => f(),
			retryMs: 100000,
		})
		q.register('a', definition())
		q.register(
			'b',
			definition(async () => false, ['other']),
		)
		await q.flush()
		void q.enqueue('a', 'x:run', {}).catch(() => {})
		await expect.poll(() => online).toBe(false)
		const id = q.state().pending[0].id
		const second = q.enqueue('b', 'x:run', {})
		await q.flush()
		online = true
		await q.retry()
		expect(attempts).toEqual([1])
		await q.discardWrite(id)
		await q.flush()
		expect(await second).toBe(null)
		expect(attempts).toEqual([1, 2])
		await q.close()
		await storage.cleanup()
	})
	test(`${kind}: absence obtained before owner death cannot authorize replay`, async () => {
		const storage = await testStorage(kind),
			native = deferred<null>(),
			queried = deferred<void>(),
			fresh = deferred<void>()
		let calls = 0,
			effects = 0,
			alive = true,
			queries = 0
		const adapter: SyncPersistence = {
			...storage.store,
			openSession: async () => ({
				proof: 'ordered-test',
				isAlive: async () => alive,
				close: async () => {
					alive = false
				},
			}),
		}
		const config = {
			storage: adapter,
			scope: 'evidence',
			online: () => true,
			ledger: <T>(f: () => Promise<T>) => f(),
			retryMs: 100000,
		}
		const a = deliveryQueue({
				...config,
				execute: async () => {
					calls++
					await native.promise
					effects++
					return null
				},
			}),
			b = deliveryQueue({
				...config,
				execute: async () => {
					calls++
					effects++
					return null
				},
			})
		a.register('a', definition())
		b.register(
			'a',
			definition(async () => {
				queries++
				const value = effects > 0
				queried.resolve()
				await fresh.promise
				return value
			}),
		)
		await a.flush()
		await b.flush()
		void a.enqueue('a', 'x:run', {}).catch(() => {})
		await expect.poll(() => calls).toBe(1)
		await storage.store.outbox!('evidence', (state) => {
			state.entries[0].leaseUntil = 0
		})
		const recovering = b.retry()
		await queried.promise
		await a.close()
		native.resolve(null)
		await expect.poll(() => alive).toBe(false)
		fresh.resolve()
		await recovering
		expect(calls).toBe(1)
		await b.retry()
		expect(calls).toBe(1)
		expect(queries).toBeGreaterThanOrEqual(2)
		expect(b.state().pendingCount).toBe(0)
		await b.close()
		await storage.cleanup()
	})
}

for (const kind of storageKinds) {
	test(`${kind}: reentrant native close retains ownership until the registered call settles`, async () => {
		const storage = await testStorage(kind),
			native = deferred<null>()
		let released = false,
			closing: Promise<void> | undefined
		let q: ReturnType<typeof deliveryQueue>
		const adapter: SyncPersistence = {
			...storage.store,
			openSession: async () => ({
				proof: 'registered',
				isAlive: async () => !released,
				close: async () => {
					released = true
				},
			}),
		}
		q = deliveryQueue({
			storage: adapter,
			scope: 'registered',
			online: () => true,
			execute: () => {
				closing = q.close()
				return native.promise
			},
			ledger: (f) => f(),
		})
		q.register('a', definition())
		await q.flush()
		void q.enqueue('a', 'x:run', {}).catch(() => {})
		await expect.poll(() => closing !== undefined).toBe(true)
		await closing
		expect(released).toBe(false)
		native.resolve(null)
		await expect.poll(() => released).toBe(true)
		await storage.cleanup()
	})
	test(`${kind}: discarding an unresolved recovery query releases later delivery`, async () => {
		const storage = await testStorage(kind),
			query = deferred<boolean | undefined>(),
			entered = deferred<void>()
		let online = false,
			calls = 0
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'query-cancel',
			online: () => online,
			execute: async () => {
				calls++
				return null
			},
			ledger: (f) => f(),
		})
		q.register(
			'a',
			definition(async () => {
				entered.resolve()
				return query.promise
			}),
		)
		q.register(
			'b',
			definition(async () => false, ['other']),
		)
		await q.flush()
		void q.enqueue('a', 'x:run', {}).catch(() => {})
		await q.flush()
		const id = q.state().pending[0].id
		await storage.store.outbox!('query-cancel', (state) => {
			Object.assign(state.entries[0], { delivery: 'sent', sentBy: 'gone' })
		})
		online = true
		const draining = q.retry()
		await entered.promise
		await q.discardWrite(id)
		const answer = q.enqueue('b', 'x:run', {})
		await q.flush()
		expect(await answer).toBe(null)
		expect(calls).toBe(1)
		await draining
		query.resolve(undefined)
		await q.close()
		await storage.cleanup()
	})
	for (const landed of [false, true])
		test(`${kind}: ${landed ? 'positive' : 'negative'} evidence cannot change a newer durable sender`, async () => {
			const storage = await testStorage(kind)
			let armed = false,
				calls = 0,
				online = false,
				swapped = false
			const adapter: SyncPersistence = {
				...storage.store,
				openSession: async () => ({
					proof: 'sender-check',
					isAlive: async () => false,
					close: async () => {},
				}),
				async outbox(scope, change, selection) {
					let checked = false
					const result = await storage.store.outbox!(
						scope,
						(state) => {
							const answer = change(state)
							// SAFETY: deliveryQueue's adapter callback returns its transaction value and state.
							const transaction = answer as { value?: boolean }
							checked = armed && transaction.value === true
							return answer
						},
						selection,
					)
					if (checked) {
						armed = false
						swapped = true
						await storage.store.outbox!(scope, (state) => {
							Object.assign(state.entries[0], {
								owner: 'new-peer',
								sentBy: 'new-peer',
								sentProof: 'new-proof',
								leaseUntil: Date.now() + 30000,
							})
						})
					}
					return result
				},
			}
			const q = deliveryQueue({
				storage: adapter,
				scope: 'sender-check',
				online: () => online,
				execute: async () => {
					calls++
					return null
				},
				ledger: (f) => f(),
			})
			q.register(
				'a',
				definition(async () => landed),
			)
			await q.flush()
			void q.enqueue('a', 'x:run', {}).catch(() => {})
			await q.flush()
			await storage.store.outbox!('sender-check', (state) => {
				Object.assign(state.entries[0], {
					delivery: 'sent',
					sentBy: 'gone',
					sentProof: 'sender-check',
				})
			})
			armed = true
			online = true
			await q.retry()
			expect(swapped).toBe(true)
			expect(calls).toBe(0)
			const saved = await storage.store.outbox!('sender-check', (state) => state.entries[0])
			expect(saved).toMatchObject({ delivery: 'sent', sentBy: 'new-peer', owner: 'new-peer' })
			await q.close()
			await storage.cleanup()
		})
}
