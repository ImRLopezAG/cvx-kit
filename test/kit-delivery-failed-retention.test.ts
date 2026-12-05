// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { deliveryQueue } from '../src/sync/delivery'
import { outboxCharge } from '../src/sync/outbox-records'
import type { SyncFailedWrite, SyncOutboxState } from '../src/sync/outbox-state'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { checkPersistence, memoryAdapter } from '../src/sync/persistence'

const scope = 'failed-retention'
const failed = (id: string, createdAt = Date.now()): SyncFailedWrite => ({
	id,
	name: 'rows:save',
	args: '{"secret":"private"}',
	message: 'rejected',
	createdAt,
})
const pending = { id: 'pending', name: 'rows:save', args: '{}', fingerprint: 'rows', createdAt: 1 }
const snapshot = (state: SyncOutboxState) => state

// Erasure, scope, selection and transaction-rollback tests exercise each adapter's own
// storage code and run everywhere; retention policy is shared queue logic (memory only).
for (const kind of storageKinds) {
	test(`${kind}: discard deletes a terminal failed payload durably`, async () => {
		const storage = await testStorage(kind)
		await storage.store.outbox!(scope, (state) => state.failed.push(failed('discard')))
		const q = deliveryQueue({
			storage: storage.store,
			scope,
			online: () => false,
			execute: async () => null,
			ledger: (f) => f(),
		})
		try {
			await q.prepare()
			expect(q.state().failed).toHaveLength(1)
			await q.discardWrite('discard')
			expect(q.state().failed).toEqual([])
			await q.close()
			await storage.reopen()
			const saved = await storage.store.outbox!(scope, snapshot)
			expect(saved.failed).toEqual([])
			expect(saved.count).toBe(0)
			expect(saved.bytes).toBe(0)
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})
	test(`${kind}: clearFailed preserves pending writes, holds and other scopes`, async () => {
		const storage = await testStorage(kind)
		await storage.store.outbox!(scope, (state) => {
			state.entries.push(pending)
			state.failed.push(failed('a'), failed('b'))
			state.held = true
			state.holdCause = 'manual'
		})
		await storage.store.outbox!('other', (state) => state.failed.push(failed('other')))
		const q = deliveryQueue({
			storage: storage.store,
			scope,
			online: () => false,
			execute: async () => null,
			ledger: (f) => f(),
		})
		try {
			await q.prepare()
			await q.clearFailed()
			expect(q.state().failed).toEqual([])
			await q.close()
			await storage.reopen()
			const saved = await storage.store.outbox!(scope, snapshot)
			expect(saved.entries).toEqual([pending])
			expect(saved.failed).toEqual([])
			expect(saved.held).toBe(true)
			expect(saved.count).toBe(1)
			expect(saved.bytes).toBe(outboxCharge(pending))
			expect(await storage.store.outbox!('other', (state) => state.failed)).toHaveLength(1)
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})
	if (kind === 'memory')
		test(`${kind}: load prunes expired failures and retains only the newest configured count`, async () => {
			const storage = await testStorage(kind)
			const now = Date.now()
			await storage.store.outbox!(scope, (state) => {
				state.entries.push(pending)
				state.failed.push(
					{ ...failed('newest', now - 20000), failedAt: now },
					failed('expired', now - 20000),
					failed('middle', now - 1000),
					failed('old', now - 2000),
				)
			})
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
				failedMaxAgeMs: 10000,
				failedMaxEntries: 2,
			})
			try {
				await q.prepare()
				expect(
					q
						.state()
						.failed.map((row) => row.id)
						.sort(),
				).toEqual(['middle', 'newest'])
				const saved = await storage.store.outbox!(scope, snapshot)
				expect(saved.count).toBe(3)
				expect(saved.bytes).toBe(
					[...saved.entries, ...saved.failed].reduce((sum, row) => sum + outboxCharge(row), 0),
				)
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	if (kind === 'memory')
		test(`${kind}: defaults retain at most 100 failures younger than seven days`, async () => {
			const storage = await testStorage(kind)
			const now = Date.now()
			await storage.store.outbox!(scope, (state) => {
				state.failed.push(failed('expired', now - 7 * 86400000))
				for (let i = 0; i < 102; i++) state.failed.push(failed(String(i), now - 1000 + i))
			})
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
			})
			try {
				await q.prepare()
				expect(q.state().failed).toHaveLength(100)
				expect(q.state().failed.some((row) => ['expired', '0', '1'].includes(row.id))).toBe(false)
				expect((await storage.store.outbox!(scope, snapshot)).count).toBe(100)
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	if (kind === 'memory')
		test(`${kind}: rejection retention can be disabled without losing the caller's rejection`, async () => {
			const storage = await testStorage(kind)
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => true,
				execute: async () => {
					throw new Error('server refused this write')
				},
				ledger: (f) => f(),
				failedMaxEntries: 0,
			})
			q.register('rows', {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => false,
				confirmed() {},
			})
			try {
				await expect(q.enqueue('rows', 'rows:save', { secret: 'private' })).rejects.toThrow(
					'server refused this write',
				)
				await q.flush()
				expect(q.state().failed).toEqual([])
				const saved = await storage.store.outbox!(scope, snapshot)
				expect(saved.count).toBe(0)
				expect(saved.bytes).toBe(0)
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	if (kind === 'memory')
		test(`${kind}: zero lifetime deletes failures even after the device clock moves backward`, async () => {
			const storage = await testStorage(kind)
			await storage.store.outbox!(scope, (state) =>
				state.failed.push(failed('future', Date.now() + 86400000)),
			)
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
				failedMaxAgeMs: 0,
			})
			try {
				await q.prepare()
				expect((await storage.store.outbox!(scope, snapshot)).failed).toEqual([])
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	if (kind === 'memory')
		test(`${kind}: admission reclaims expired failed accounting while offline`, async () => {
			const storage = await testStorage(kind)
			const now = Date.now()
			vi.spyOn(Date, 'now').mockReturnValue(now)
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
				maxEntries: 1,
				failedMaxAgeMs: 1000,
			})
			q.register('rows', {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => false,
				confirmed() {},
			})
			try {
				await q.prepare()
				await storage.store.outbox!(scope, (state) => state.failed.push(failed('peer')))
				vi.mocked(Date.now).mockReturnValue(now + 1000)
				void q.enqueue('rows', 'rows:save', {}).catch(() => {})
				await q.flush()
				const saved = await storage.store.outbox!(scope, snapshot)
				expect(saved.entries).toHaveLength(1)
				expect(saved.failed).toEqual([])
				expect(saved.count).toBe(1)
			} finally {
				vi.restoreAllMocks()
				await q.close()
				await storage.cleanup()
			}
		})
	test(`${kind}: failed record selection leaves pending records untouched`, async () => {
		const storage = await testStorage(kind)
		try {
			await storage.store.outbox!(scope, (state) => {
				state.entries.push(pending)
				state.failed.push(failed('selected'))
			})
			await storage.store.outbox!(
				scope,
				(state) => {
					expect(state.entries).toEqual([])
					expect(state.failed).toHaveLength(1)
					state.failed = []
				},
				{ failed: true },
			)
			const saved = await storage.store.outbox!(scope, snapshot)
			expect(saved.entries).toEqual([pending])
			expect(saved.failed).toEqual([])
			expect(saved.count).toBe(1)
			expect(saved.bytes).toBe(outboxCharge(pending))
		} finally {
			await storage.cleanup()
		}
	})
	if (kind === 'memory')
		test(`${kind}: failures expire durably while an idle offline queue stays open`, async () => {
			const storage = await testStorage(kind)
			await storage.store.outbox!(scope, (state) => state.failed.push(failed('expires')))
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
				failedMaxAgeMs: 100,
			})
			try {
				await q.prepare()
				expect(q.state().failed).toHaveLength(1)
				await expect
					.poll(async () => (await storage.store.outbox!(scope, snapshot)).failed.length)
					.toBe(0)
				expect(q.state().failed).toEqual([])
				const saved = await storage.store.outbox!(scope, snapshot)
				expect(saved.count).toBe(0)
				expect(saved.bytes).toBe(0)
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	if (kind === 'memory')
		test(`${kind}: rejection prunes the oldest failure atomically and starts age at rejection`, async () => {
			const storage = await testStorage(kind)
			await storage.store.outbox!(scope, (state) =>
				state.failed.push(failed('older', Date.now() - 500)),
			)
			const q = deliveryQueue({
				storage: storage.store,
				scope,
				online: () => true,
				execute: async () => {
					throw new Error('latest refusal')
				},
				ledger: (f) => f(),
				failedMaxEntries: 1,
			})
			q.register('rows', {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => false,
				confirmed() {},
			})
			try {
				await expect(q.enqueue('rows', 'rows:save', { secret: 'latest' })).rejects.toThrow(
					'latest refusal',
				)
				await q.flush()
				const saved = await storage.store.outbox!(scope, snapshot)
				expect(saved.failed).toHaveLength(1)
				expect(saved.failed[0].id).not.toBe('older')
				expect(saved.failed[0].failedAt).toBeGreaterThanOrEqual(saved.failed[0].createdAt)
				expect(saved.count).toBe(1)
				expect(saved.bytes).toBe(outboxCharge(saved.failed[0]))
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	test(`${kind}: a failed discard transaction retains its payload until a successful retry`, async () => {
		const storage = await testStorage(kind)
		await storage.store.outbox!(scope, (state) => state.failed.push(failed('rollback')))
		let fail = false
		const store = {
			...storage.store,
			outbox: async <T>(
				key: string,
				change: (state: SyncOutboxState) => T,
				select?: import('../src/sync/outbox-records').OutboxSelection,
			) =>
				storage.store.outbox!(
					key,
					(state) => {
						const answer = change(state)
						if (fail) throw new Error('storage rejected')
						return answer
					},
					select,
				),
		}
		const q = deliveryQueue({
			storage: store,
			scope,
			online: () => false,
			execute: async () => null,
			ledger: (f) => f(),
		})
		try {
			await q.prepare()
			fail = true
			await expect(q.discardWrite('rollback')).rejects.toThrow('storage rejected')
			expect((await storage.store.outbox!(scope, snapshot)).failed).toHaveLength(1)
			expect(q.state().failed).toHaveLength(1)
			fail = false
			await q.discardWrite('rollback')
			expect((await storage.store.outbox!(scope, snapshot)).failed).toEqual([])
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})
}

test('conformance rejects a driver that ignores failed record selection', async () => {
	const base = memoryAdapter()
	await expect(
		checkPersistence({
			...base,
			outbox: (scope, change, select) =>
				base.outbox!(scope, change, select ? { ...select, failed: false } : select),
		}),
	).rejects.toThrow('failed')
})

test('unregister prevents new admission for a released mutation', async () => {
	const q = deliveryQueue({
		storage: memoryAdapter(),
		scope,
		online: () => false,
		execute: async () => null,
		ledger: (f) => f(),
	})
	try {
		q.register('rows', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		q.unregister('rows')
		await expect(q.enqueue('rows', 'rows:save', {})).rejects.toThrow('Mutation is not registered')
	} finally {
		await q.close()
	}
})
