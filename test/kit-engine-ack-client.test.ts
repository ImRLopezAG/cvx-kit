// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { ConvexError } from 'convex/values'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
for (const kind of storageKinds)
	test(`${kind}: duplicate server control error acknowledges without fabricating the original result`, async () => {
		const s = await testStorage(kind)
		let calls = 0
		const q = deliveryQueue({
			storage: s.store,
			scope: 'ack',
			serverLedger: true,
			online: () => true,
			ledger: (f) => f(),
			execute: async (_ref, args) => {
				// SAFETY: ledger mode attaches the typed clientId/seq envelope before native handoff.
				calls++
				if (calls === 1)
					// SAFETY: the queue attaches its own clientId/seq envelope in ledger mode.
					throw new ConvexError({
						_sync: 'already-applied',
						...(args._sync as { clientId: string; seq: number }),
					})
				return 'actual-result'
			},
		})
		const d: DeliveryDefinition = {
			targets: new Set(['rows']),
			activate: (_a, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		}
		q.register('rows', d)
		try {
			await expect(q.enqueue('rows', 'x:write', {})).rejects.toThrow('result is unavailable')
			await expect(q.enqueue('rows', 'x:write', {})).resolves.toBe('actual-result')
			await q.flush()
			expect(q.state().failed).toEqual([])
			expect(q.state().pendingCount).toBe(0)
		} finally {
			await q.close()
			await s.cleanup()
		}
	})
