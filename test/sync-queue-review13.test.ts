import { test, expect } from 'vite-plus/test'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { writeQueue, encodeWriteValue } from '../src/sync/write-queue'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
const desc = {
	format: 1,
	eligibility: 'write',
	fingerprint: 'x',
	table: 'items',
	operation: 'patch',
	fields: ['name'],
	validators: {},
	server: [],
	constraints: {},
	idArg: 'id',
	lifetimeMs: 60000,
} as const
const manifest = unsafeTrustGeneratedSyncManifest({
	patch: desc,
	insert: { ...desc, operation: 'insert' },
})
const gate = () => {
	let resolve!: () => void
	const promise = new Promise<void>((yes) => {
		resolve = yes
	})
	return { resolve, promise }
}
for (const kind of storageKinds) {
	test(`saved result validates manifest before activation: ${kind}`, async () => {
		const f = await testStorage(kind),
			createdAt = Date.now()
		await f.store.outbox!('A', (state) =>
			state.entries.push({
				id: 'old',
				createdAt,
				name: 'patch',
				fingerprint: 'old',
				args: encodeWriteValue({ id: 'a', name: 'original' }),
				result: 'null',
			}),
		)
		let activated = 0,
			sent = 0
		const q = writeQueue({
			scope: 'A',
			storage: f.store,
			durable: false,
			manifest,
			options: {},
			online: () => true,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async () => {
				sent++
				return null
			},
			activate: (_e, answer) => {
				activated++
				return answer()
			},
		})
		await q.ready
		await q.flush()
		const state = q.state()
		q.close()
		await f.cleanup()
		expect({ activated, sent, pending: state.pendingCount }).toEqual({
			activated: 0,
			sent: 0,
			pending: 0,
		})
		expect(state.failed.map((e) => e.originalArgs)).toEqual([{ id: 'a', name: 'original' }])
	})
	test(`dependency reservation is consumed on rewrite and failure: ${kind}`, async () => {
		const f = await testStorage(kind)
		let online = false,
			max = 0
		const original = f.store.outbox!
		// SAFETY: the metering wrapper preserves the generic outbox result and transaction boundary.
		const storage = {
			...f.store,
			outbox: (async (...args: Parameters<typeof original>) => {
				const r = await original(...args)
				const bytes = await original('A', (s) => s.bytes, {})
				max = Math.max(max, bytes ?? 0)
				return r
			}) as typeof original,
		}
		const q = writeQueue({
			scope: 'A',
			storage,
			durable: false,
			manifest,
			options: { maxBytes: 27000 },
			online: () => online,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async (n) => {
				if (n === 'insert') return 'real-id'
				throw Error('terminal')
			},
			activate: (_e, answer) => answer(),
		})
		await q.ready
		const a = q
				.enqueue('insert', { name: 'new' }, { clientKey: 'sync:local:bytes' })
				.catch((e) => e),
			b = q.enqueue('patch', { id: 'sync:local:bytes', name: 'x'.repeat(10000) }).catch((e) => e)
		await q.flush()
		const admitted = max
		online = true
		await q.flush()
		await Promise.all([a, b])
		const state = q.state()
		q.close()
		await f.cleanup()
		expect(admitted).toBeLessThan(27000)
		expect(max).toBeLessThanOrEqual(27000)
		expect(state.failed[0].originalArgs.id).toBe('sync:local:bytes')
	})
}

for (const kind of storageKinds) {
	test(`flush waits for peer lease and reconciles its caller: ${kind}`, async () => {
		const f = await testStorage(kind)
		let online = false,
			settled = false
		const q = writeQueue({
			scope: 'A',
			storage: f.store,
			durable: false,
			manifest,
			options: { retryMs: 100000 },
			online: () => online,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async () => null,
			activate: (_e, a) => a(),
		})
		await q.ready
		const p = q
			.enqueue('patch', { id: 'a', name: 'x' })
			.finally(() => {
				settled = true
			})
			.catch((e) => e)
		await q.flush()
		await f.store.outbox!('A', (s) => {
			s.entries[0].owner = 'peer'
			s.entries[0].leaseUntil = Date.now() + 10000
		})
		online = true
		let flushed = false
		const flush = q.flush().then(() => {
			flushed = true
		})
		await new Promise((r) => setTimeout(r, 20))
		const premature = flushed
		await f.store.outbox!('A', (s) => {
			s.entries = []
		})
		await flush
		const observed = settled
		q.close()
		await p
		await f.cleanup()
		expect(premature).toBe(false)
		expect(observed).toBe(true)
	})
	test(`flush covers dependent admitted during confirmation: ${kind}`, async () => {
		const f = await testStorage(kind),
			refresh = gate()
		let confirming = false,
			settled = false
		const q = writeQueue({
			scope: 'A',
			storage: f.store,
			durable: false,
			manifest,
			options: {},
			online: () => true,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async (n) => (n === 'insert' ? 'real-id' : null),
			activate: async (e, a) => {
				const r = await a()
				if (e.name === 'insert') {
					confirming = true
					await refresh.promise
				}
				return r
			},
		})
		await q.ready
		const a = q.enqueue('insert', { name: 'new' }, { clientKey: 'sync:local:p' }).catch((e) => e)
		await expect.poll(() => confirming).toBe(true)
		const b = q
			.enqueue('patch', { id: 'sync:local:p', name: 'late' })
			.finally(() => {
				settled = true
			})
			.catch((e) => e)
		await expect.poll(() => q.state().pending.every((e) => e.status !== 'saving')).toBe(true)
		const flush = q.flush()
		refresh.resolve()
		await flush
		const observed = settled
		q.close()
		await Promise.all([a, b])
		await f.cleanup()
		expect(observed).toBe(true)
	})
	test(`peer receipt confirmation failure settles and archives original caller: ${kind}`, async () => {
		const f = await testStorage(kind)
		let online = false,
			settled = false
		const q = writeQueue({
			scope: 'A',
			storage: f.store,
			durable: false,
			manifest,
			options: {},
			online: () => online,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async () => null,
			activate: async (_e, a) => {
				await a()
				throw Error('refresh terminal')
			},
		})
		await q.ready
		const p = q
			.enqueue('patch', { id: 'a', name: 'original' })
			.finally(() => {
				settled = true
			})
			.catch((e) => e)
		await q.flush()
		await f.store.outbox!('A', (s) => {
			s.entries = []
		})
		online = true
		await q.flush().catch(() => {})
		const state = q.state(),
			observed = settled
		q.close()
		await p
		await f.cleanup()
		expect(observed).toBe(true)
		expect(state.pendingCount).toBe(0)
		expect(state.failed.map((e) => e.originalArgs)).toEqual([{ id: 'a', name: 'original' }])
	})
}
