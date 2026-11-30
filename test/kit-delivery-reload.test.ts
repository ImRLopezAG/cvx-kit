// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
for (const kind of storageKinds)
	for (const mode of ['queued', 'fallback-landed', 'fallback-absent', 'ledger'] as const)
		test(`${kind}: reload handles ${mode} before the old lease expires`, async () => {
			const s = await testStorage(kind)
			let calls = 0,
				checks = 0
			const old = deliveryQueue({
				storage: s.store,
				scope: 'fast',
				online: () => false,
				serverLedger: mode === 'ledger',
				ledger: (f) => f(),
				execute: async () => null,
			})
			const definition: DeliveryDefinition = {
				targets: new Set(['rows']),
				activate: (_a, _k, answer) => answer(),
				landed: async () => {
					checks++
					return mode === 'fallback-landed'
				},
				confirmed() {},
			}
			old.register('rows', definition)
			void old.enqueue('rows', 'x:write', {}).catch(() => {})
			await old.flush()
			await old.close()
			await s.store.outbox!('fast', (state) => {
				Object.assign(state.entries[0], {
					owner: 'previous',
					leaseUntil: Date.now() + 30000,
					delivery: mode === 'queued' ? 'queued' : 'sent',
					sentBy: mode === 'queued' ? undefined : 'previous',
					sentAttempt: mode === 'queued' ? undefined : 'previous',
				})
			})
			const warm = deliveryQueue({
				storage: s.store,
				scope: 'fast',
				online: () => true,
				serverLedger: mode === 'ledger',
				ledger: (f) => f(),
				execute: async () => {
					calls++
					return null
				},
			})
			warm.register('rows', definition)
			try {
				await warm.flush()
				await expect
					.poll(
						() =>
							mode === 'fallback-absent'
								? warm.state().pending[0]?.status
								: warm.state().pendingCount,
						{ timeout: 1000 },
					)
					.toBe(mode === 'fallback-absent' ? 'uncertain' : 0)
				expect(calls).toBe(mode === 'queued' || mode === 'ledger' ? 1 : 0)
				if (mode.startsWith('fallback')) expect(checks).toBeGreaterThan(0)
			} finally {
				await warm.close()
				await s.cleanup()
			}
		})
