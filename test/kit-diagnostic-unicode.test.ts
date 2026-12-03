// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue } from '../src/sync/delivery'
import { memoryAdapter } from '../src/sync/persistence'
test('failure diagnostic truncation preserves a code point at the length boundary', async () => {
	const storage = memoryAdapter(),
		error = new Error('a'.repeat(1023) + '😀' + 'b'.repeat(4000))
	const q = deliveryQueue({
		storage,
		scope: 'A',
		retainOutcomes: true,
		online: () => true,
		ledger: async (f) => f(),
		execute: async () => {
			throw error
		},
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
		await expect(reply).rejects.toBe(error)
		await q.flush()
		const failed = await storage.outbox!('A', (s) => s.failed)
		expect(failed).toHaveLength(1)
		expect(failed[0].message.isWellFormed()).toBe(true)
		expect(new TextEncoder().encode(failed[0].message).byteLength).toBeLessThanOrEqual(4096)
	} finally {
		await q.close()
	}
})
