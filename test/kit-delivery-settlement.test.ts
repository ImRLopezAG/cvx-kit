// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import type { SyncPersistence } from '../src/sync'
import { testStorage } from './fixture-sync/stores'
function deferred<T>() {
	let resolve!: (v: T) => void, reject!: (e: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
const definition = (landed: () => Promise<boolean>): DeliveryDefinition => ({
	targets: new Set(['rows']),
	activate: (_a, _id, answer) => answer(),
	landed,
	confirmed() {},
})
// Settlement is shared delivery logic: one adapter per group, alternating memory and
// IndexedDB (asynchronous transactions).
for (const kind of ['indexeddb'] as const) {
	for (const outcome of ['success', 'rejection'] as const)
		for (const peer of [false, true])
			test(`${kind}: ${peer ? 'landed-recovery' : outcome === 'success' ? 'ack' : 'reject'} commit then hold settles own ${outcome}`, async () => {
				const storage = await testStorage(kind),
					native = deferred<string>()
				let calls = 0,
					landed = false,
					held = false,
					result: import('convex/values').Value = 'pending',
					resultCode: string | undefined
				let a: ReturnType<typeof deliveryQueue>
				const adapter: SyncPersistence = {
					...storage.store,
					async outbox(scope, change, select) {
						let removed = false
						const answer = await storage.store.outbox!(
							scope,
							(state) => {
								const before = state.entries.length
								const answer = change(state)
								removed = before > 0 && state.entries.length === 0
								return answer
							},
							select,
						)
						if (removed && !held) {
							held = true
							a.hold()
						}
						return answer
					},
				}
				const config = {
					storage: adapter,
					scope: 'commit-hold',
					online: () => true,
					ledger: <T>(f: () => Promise<T>) => f(),
					retryMs: 100000,
				}
				a = deliveryQueue({
					...config,
					execute: async () => {
						calls++
						return native.promise
					},
				})
				const b = deliveryQueue({
					...config,
					execute: async () => {
						throw new Error('peer must not send')
					},
				})
				a.register(
					'write',
					definition(async () => landed),
				)
				b.register(
					'write',
					definition(async () => landed),
				)
				await a.flush()
				await b.flush()
				void a.enqueue('write', 'x:write', {}).then(
					(value) => {
						result = value
					},
					(error) => {
						result = error.message
						resultCode = error.code
					},
				)
				await expect.poll(() => calls).toBe(1)
				if (peer) {
					await storage.store.outbox!('commit-hold', (state) => {
						state.entries[0].leaseUntil = 0
					})
					await b.retry()
				}
				if (outcome === 'success') native.resolve('own-result')
				else native.reject(new Error('own-rejection'))
				if (peer) {
					landed = true
					await b.retry()
				}
				try {
					await expect.poll(() => held).toBe(true)
					await a.retry() // Observe the peer removal without resuming presentation.
					if (peer && outcome === 'rejection') {
						// This obsolete rejection predates the peer's authoritative retirement.
						await expect.poll(() => resultCode).toBe('WRITE_OUTCOME_UNKNOWN')
					} else {
						await expect
							.poll(() => result)
							.toBe(outcome === 'success' ? 'own-result' : 'own-rejection')
						if (outcome === 'rejection') expect(resultCode).toBe('WRITE_FAILED')
					}
					await a.resume()
					await a.flush()
					if (peer && outcome === 'rejection') expect(resultCode).toBe('WRITE_OUTCOME_UNKNOWN')
					else expect(result).toBe(outcome === 'success' ? 'own-result' : 'own-rejection')
					expect(a.state().pending).toEqual([])
				} finally {
					await a.close()
					await b.close()
					await storage.cleanup()
				}
			})
	for (const outcome of ['success', 'rejection'] as const)
		test(`${kind}: peer acknowledgement settles original ${outcome} without closing caller`, async () => {
			const storage = await testStorage(kind),
				native = deferred<string>()
			let calls = 0,
				landed = false,
				result: import('convex/values').Value = 'pending',
				resultCode: string | undefined
			const config = {
				storage: storage.store,
				scope: 'peer-terminal',
				online: () => true,
				ledger: <T>(f: () => Promise<T>) => f(),
				retryMs: 100000,
			}
			const a = deliveryQueue({
					...config,
					execute: async () => {
						calls++
						return native.promise
					},
				}),
				b = deliveryQueue({
					...config,
					execute: async () => {
						throw new Error('peer must not send')
					},
				})
			a.register(
				'write',
				definition(async () => landed),
			)
			b.register(
				'write',
				definition(async () => landed),
			)
			await a.flush()
			await b.flush()
			void a.enqueue('write', 'x:write', {}).then(
				(value) => {
					result = value
				},
				(error) => {
					result = error.message
					resultCode = error.code
				},
			)
			await expect.poll(() => calls).toBe(1)
			await storage.store.outbox!('peer-terminal', (state) => {
				state.entries[0].leaseUntil = 0
			})
			await b.retry()
			if (outcome === 'success') native.resolve('original-result')
			else native.reject(new Error('original-rejection'))
			// Let the original transport settle while the peer still owns its durable row.
			await new Promise<void>((resolve) => setImmediate(resolve))
			landed = true
			await b.retry()
			await a.retry()
			await a.flush()
			try {
				if (outcome === 'success') expect(result).toBe('original-result')
				else expect(resultCode).toBe('WRITE_OUTCOME_UNKNOWN')
				expect(a.state().pending).toEqual([])
				expect(await storage.store.outbox!('peer-terminal', (s) => s.entries)).toEqual([])
			} finally {
				await a.close()
				await b.close()
				await storage.cleanup()
			}
		})
}
for (const kind of ['memory'] as const)
	test(`${kind}: reclaimed ledger sender consumes its own known native outcome`, async () => {
		const storage = await testStorage(kind),
			native = deferred<string>()
		let calls = 0
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'reclaimed',
			serverLedger: true,
			online: () => true,
			ledger: (f) => f(),
			execute: async () => {
				calls++
				return native.promise
			},
		})
		q.register(
			'a',
			definition(async () => false),
		)
		await q.flush()
		let result: import('convex/values').Value = 'pending'
		void q.enqueue('a', 'x:run', {}).then(
			(value) => {
				result = value
			},
			(error) => {
				result = error.message
			},
		)
		await expect.poll(() => calls).toBe(1)
		await storage.store.outbox!('reclaimed', (s) => {
			Object.assign(s.entries[0], { owner: 'peer', sentBy: 'peer', leaseUntil: Date.now() + 30000 })
		})
		native.resolve('original-result')
		await new Promise<void>((resolve) => setImmediate(resolve))
		await storage.store.outbox!('reclaimed', (s) => {
			for (const entry of s.entries) entry.leaseUntil = 0
		})
		try {
			await q.retry()
			expect(result).toBe('original-result')
			expect(q.state().pending).toEqual([])
			expect(calls).toBe(1)
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})

for (const kind of ['indexeddb'] as const)
	for (const outcome of ['ack', 'reject', 'discard'] as const)
		test(`${kind}: ${outcome} during an earlier preparation cannot reactivate a terminal record`, async () => {
			const storage = await testStorage(kind)
			const entry = (id: string) => ({
				id,
				name: `p:${id}`,
				args: '{}',
				fingerprint: id,
				collectionId: id,
				targets: [id],
				delivery: 'queued' as const,
				createdAt: 1,
				clientKey: `sync:local:${id}`,
			})
			await storage.store.outbox!('A', (state) => {
				state.entries.push(entry('one'), entry('two'))
			})
			const gate = deferred<void>()
			const activated: string[] = []
			const common = {
				storage: storage.store,
				scope: 'A',
				ledger: <T>(action: () => Promise<T>) => action(),
				retryMs: 100000,
			}
			const observer = deliveryQueue({ ...common, online: () => false, execute: async () => null })
			const peer = deliveryQueue({
				...common,
				online: () => true,
				execute: async () => {
					if (outcome === 'reject') throw new Error('peer rejected')
					return null
				},
			})
			try {
				for (const id of ['one', 'two'])
					observer.register(id, {
						targets: new Set([id]),
						optimistic: true,
						activate: (_args, _id, answer) => {
							activated.push(id)
							return {
								prepared: id === 'one' ? gate.promise : Promise.resolve(),
								presentation: answer(),
							}
						},
						landed: async () => false,
						confirmed() {},
					})
				await expect.poll(() => activated).toEqual(['one'])
				if (outcome === 'discard') await observer.discardWrite('two')
				else {
					peer.register(
						'two',
						definition(async () => false),
					)
					await peer.flush()
				}
				expect(
					await storage.store.outbox!('A', (state) => state.entries.map((row) => row.id)),
				).toEqual(['one'])
				gate.resolve()
				await observer.prepare()
				await observer.flush()
				expect(activated).toEqual(['one'])
				expect(observer.state().pending.map((row) => row.id)).toEqual(['one'])
			} finally {
				gate.resolve()
				await observer.close()
				await peer.close()
				await storage.cleanup()
			}
		})

for (const kind of ['memory'] as const)
	for (const outcome of ['ack', 'reject', 'discard'] as const)
		test(`${kind}: ${outcome} invalidates an activation still waiting to predict`, async () => {
			const storage = await testStorage(kind)
			const gate = deferred<void>(),
				native = deferred<string>()
			let pending!: () => boolean,
				sends = 0,
				predictions = 0
			const queue = deliveryQueue({
				storage: storage.store,
				scope: 'A',
				online: () => true,
				ledger: (action) => action(),
				retryMs: 100000,
				execute: () => {
					sends++
					return native.promise
				},
			})
			queue.register('rows\nwrite', {
				targets: new Set(['rows']),
				optimistic: true,
				activate: (_args, _id, answer, _retry, _error, _targets, isPending) => {
					pending = isPending
					return {
						prepared: gate.promise,
						presentation: gate.promise.then(() => {
							if (pending()) predictions++
							return answer()
						}),
					}
				},
				landed: async () => false,
				confirmed() {},
			})
			try {
				const reply = queue.enqueue('rows\nwrite', 'x:write', {})
				void reply.catch(() => {})
				await reply.stored
				await expect.poll(() => sends).toBe(1)
				expect(pending()).toBe(true)
				if (outcome === 'discard') {
					const id = await storage.store.outbox!('A', (state) => state.entries[0].id)
					await queue.discardWrite(id)
				} else if (outcome === 'ack') native.resolve('real-result')
				else native.reject(new Error('native rejected'))
				if (outcome === 'ack') await expect(reply).resolves.toBe('real-result')
				else await expect(reply).rejects.toBeInstanceOf(Error)
				expect(pending()).toBe(false)
				gate.resolve()
				native.resolve('late-result')
				await queue.flush()
				expect(predictions).toBe(0)
				expect(sends).toBe(1)
			} finally {
				gate.resolve()
				native.resolve('cleanup')
				await queue.close()
				await storage.cleanup()
			}
		})
