// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
for (const kind of storageKinds)
	test(`${kind}: cancelled host callback rejection is still observed`, async () => {
		const storage = await testStorage(kind)
		let online = false,
			closing: Promise<void> | undefined,
			unhandled = 0
		const observe = () => {
			unhandled++
		}
		process.on('unhandledRejection', observe)
		let q: ReturnType<typeof deliveryQueue>
		q = deliveryQueue({
			storage: storage.store,
			scope: 'callback-cancel',
			online: () => online,
			execute: async () => null,
			ledger: (f) => f(),
			onUncertain() {
				closing = q.close()
				return Promise.reject(new Error('callback cancelled after close'))
			},
		})
		const definition: DeliveryDefinition = {
			targets: new Set(['rows']),
			activate: (_a, _id, answer) => answer(),
			landed: async () => undefined,
			confirmed() {},
		}
		q.register('a', definition)
		await q.flush()
		void q.enqueue('a', 'x:run', {}).catch(() => {})
		await q.flush()
		await storage.store.outbox!('callback-cancel', (state) => {
			Object.assign(state.entries[0], { delivery: 'sent', sentBy: 'gone' })
		})
		try {
			online = true
			await q.retry()
			await closing
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(unhandled).toBe(0)
		} finally {
			process.off('unhandledRejection', observe)
			await q.close()
			await storage.cleanup()
		}
	})
