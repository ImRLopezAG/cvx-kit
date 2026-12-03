// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
for (const kind of storageKinds)
	test(`${kind}: own outcome is picked up before oldest-first budget pruning`, async () => {
		const f = await testStorage(kind)
		const q = deliveryQueue({
			storage: { ...f.store, channel: undefined },
			scope: 'A',
			retainOutcomes: true,
			maxEntries: 1,
			online: () => false,
			ledger: async (f) => f(),
			execute: async () => null,
		})
		q.register('rows\nwrite', {
			targets: new Set(['rows']),
			activate: (_a, _i, done) => done(),
			landed: async () => undefined,
			confirmed() {},
		})
		try {
			const reply = q.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			let value: unknown
			void reply.then(
				(v) => {
					value = v
				},
				(e) => {
					value = e
				},
			)
			await f.store.outbox!('A', (s) => {
				const own = s.entries[0]
				own.settled = { at: Date.now(), result: JSON.stringify('real-result') }
				for (let n = 0; n < 100; n++)
					s.entries.push({
						id: 'peer-' + n,
						issuedBy: 'gone',
						name: 'x:write',
						args: '{}',
						fingerprint: 'rows\nwrite',
						createdAt: Date.now(),
						settled: { at: Date.now() + n + 1, result: 'null' },
					})
			})
			// Admission must collect existing replies in this same atomic pass, before pruning.
			const second = q.enqueue('rows\nwrite', 'x:write', { other: true })
			void second.catch(() => {})
			await second.stored
			await expect.poll(() => value).toBe('real-result')
			const rows = await f.store.outbox!('A', (s) => s.entries)
			expect(rows.some((r) => r.id === 'peer-0')).toBe(true)
			expect(rows.filter((r) => r.settled)).toHaveLength(100)
		} finally {
			q.closeStoredCallers()
			await q.close()
			await f.cleanup()
		}
	})
