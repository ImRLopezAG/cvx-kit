// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import type { Value } from 'convex/values'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { testStorage } from './fixture-sync/stores'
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
// Wake logic is shared by every adapter: memory and IndexedDB alternate per test.
for (const kind of ['memory'] as const)
	for (const mode of ['normal', 'held', 'purged', 'unrelated'] as const)
		test(`${kind}: original fallback success wakes uncertainty without a retry (${mode})`, async () => {
			const storage = await testStorage(kind),
				original = deferred<Value>(),
				replacement = deferred<Value>(),
				unrelated = deferred<Value>()
			const calls: string[] = [],
				presented: Value[] = []
			let result: Value = 'pending',
				later: Value = 'pending'
			const config = {
				storage: storage.store,
				scope: 'success-wake',
				online: () => true,
				ledger: <T>(f: () => Promise<T>) => f(),
				retryMs: 100000,
			}
			const a = deliveryQueue({
				...config,
				execute: async (_ref, args) => {
					calls.push(String(args.key))
					return args.key === 'original'
						? original.promise
						: args.key === 'unrelated'
							? unrelated.promise
							: 'successor-result'
				},
			})
			const b = deliveryQueue({
				...config,
				execute: async () => {
					calls.push('replacement')
					return replacement.promise
				},
			})
			const definition: DeliveryDefinition = {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => false,
				confirmed: (_entry, value) => {
					presented.push(value)
				},
			}
			a.register('write', definition)
			b.register('write', { ...definition, confirmed() {} })
			a.register('unrelated', { ...definition, targets: new Set(['other']), confirmed() {} })
			await a.flush()
			await b.flush()
			void a.enqueue('write', 'x:write', { key: 'original' }).then(
				(value) => {
					result = value
				},
				(error) => {
					result = error.message
				},
			)
			const expire = () =>
				storage.store.outbox!('success-wake', (state) => {
					for (const row of state.entries) row.leaseUntil = 0
				})
			try {
				await expect.poll(() => calls.length).toBe(1)
				const id = a.state().pending[0].id
				await expire()
				await b.retry()
				await b.retryWrite(id)
				await expect.poll(() => calls.length).toBe(2)
				await expire()
				await a.retry()
				await a.flush()
				expect(a.state().pending[0].status).toBe('uncertain')
				if (mode === 'unrelated') {
					void a.enqueue('unrelated', 'x:write', { key: 'unrelated' }).catch(() => {})
					await expect.poll(() => calls.length).toBe(3)
				}
				void a.enqueue('write', 'x:write', { key: 'successor' }).then(
					(value) => {
						later = value
					},
					(error) => {
						later = error.message
					},
				)
				await expect.poll(() => a.state().pendingCount).toBe(mode === 'unrelated' ? 3 : 2)
				await expect
					.poll(() => storage.store.outbox!('success-wake', (s) => s.entries.length))
					.toBe(mode === 'unrelated' ? 3 : 2)
				if (mode === 'held') a.hold()
				if (mode === 'purged') await a.purge()
				original.resolve('own-success')
				if (mode === 'purged') {
					for (let turn = 0; turn < 30; turn++) await tick()
					expect(result).toBe('own-success')
					expect(later).toBe('Writes purged')
					expect(presented).toEqual([])
					expect(calls).toEqual(['original', 'replacement'])
					expect(a.state().pending).toEqual([])
					expect(await storage.store.outbox!('success-wake', (s) => s.entries)).toEqual([])
				} else {
					await expect.poll(() => result).toBe('own-success')
					if (mode === 'unrelated') unrelated.resolve('other-result')
					if (mode === 'held') {
						expect(later).toBe('pending')
						expect(presented).toEqual([])
						expect(a.state().pending.find((row) => row.id === id)?.status).toBe('confirming')
						await a.resume()
					}
					await expect.poll(() => later).toBe('successor-result')
					expect(calls).toEqual(
						mode === 'unrelated'
							? ['original', 'replacement', 'unrelated', 'successor']
							: ['original', 'replacement', 'successor'],
					)
					expect(presented).toEqual(['own-success', 'successor-result'])
				}
			} finally {
				await a.close()
				await b.close()
				replacement.reject(new Error('peer attempt rejected after logical completion'))
				await storage.cleanup()
			}
		})
for (const kind of ['indexeddb'] as const)
	for (const gate of ['peer hold', 'fresh evidence', 'missing definition'] as const)
		test(`${kind}: ${gate} gate observes changed durable/fresh facts without manual retry`, async () => {
			const storage = await testStorage(kind)
			let online = false,
				landed = false,
				calls = 0
			const config = {
				storage: storage.store,
				scope: 'gate-wake',
				online: () => online,
				ledger: <T>(f: () => Promise<T>) => f(),
				retryMs: 5,
				execute: async () => {
					calls++
					return 'done'
				},
			}
			const definition: DeliveryDefinition = {
				targets: new Set(['rows']),
				activate: (_a, _id, answer) => answer(),
				landed: async () => landed,
				confirmed() {},
			}
			const a = deliveryQueue(config)
			a.register('write', definition)
			void a.enqueue('write', 'x:write', {}).catch(() => {})
			try {
				await expect.poll(() => storage.store.outbox!('gate-wake', (s) => s.entries.length)).toBe(1)
				await a.close()
				await storage.store.outbox!('gate-wake', (s) => {
					if (gate === 'peer hold') {
						s.held = true
						s.holdCause = 'manual'
					} else if (gate === 'missing definition') s.entries[0].fingerprint = 'unknown'
					else Object.assign(s.entries[0], { delivery: 'sent', sentBy: 'old', sentAttempt: 'old' })
				})
				online = true
				const b = deliveryQueue(config)
				b.register('write', definition)
				if (gate === 'missing definition') void b.enqueue('write', 'x:write', {}).catch(() => {})
				try {
					await b.flush()
					if (gate === 'peer hold') {
						expect(b.state().held).toBe(true)
						await storage.store.outbox!('gate-wake', (s) => {
							s.held = false
						})
					} else if (gate === 'missing definition') {
						await storage.store.outbox!('gate-wake', (s) => {
							s.entries = s.entries.filter((e) => e.fingerprint !== 'unknown')
						})
					} else {
						expect(b.state().pending[0].status).toBe('uncertain')
						landed = true
					}
					await expect.poll(() => b.state().pendingCount).toBe(0)
					expect(calls).toBe(gate === 'fresh evidence' ? 0 : 1)
				} finally {
					await b.close()
				}
			} finally {
				await a.close()
				await storage.cleanup()
			}
		})
for (const kind of ['memory'] as const)
	test(`${kind}: an empty peer-held queue stops polling storage`, async () => {
		const storage = await testStorage(kind)
		await storage.store.outbox!('idle-held', (s) => {
			s.held = true
			s.holdCause = 'manual'
		})
		let reads = 0
		const counted: typeof storage.store = {
			...storage.store,
			outbox(scope, update) {
				reads++
				return storage.store.outbox!(scope, update)
			},
		}
		const queue = deliveryQueue({
			storage: counted,
			scope: 'idle-held',
			online: () => true,
			ledger: <T>(f: () => Promise<T>) => f(),
			retryMs: 1,
			execute: async () => {
				throw new Error('unexpected send')
			},
		})
		try {
			await queue.flush()
			// retryMs is 1: an idle poll would add dozens of reads in the second window.
			await new Promise((resolve) => setTimeout(resolve, 50))
			const settled = reads
			await new Promise((resolve) => setTimeout(resolve, 100))
			expect(queue.state().pendingCount).toBe(0)
			expect(reads).toBe(settled)
		} finally {
			await queue.close()
			await storage.cleanup()
		}
	})
