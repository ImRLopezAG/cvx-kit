// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { memoryAdapter, checkPersistence } from '../src/sync'

test('outbox transactions are atomic, scoped, isolated from cache eviction and rollback on errors', async () => {
	const store = memoryAdapter()
	await store.outbox!('A', (state) => {
		state.entries.push({
			id: 'one',
			name: 'writes:patch',
			args: '{}',
			fingerprint: 'v1',
			createdAt: 1,
		})
	})
	await store.write('A', 'cache', 'base', {
		now: 1,
		ttlMs: 1,
		maxEntries: 0,
		maxBytes: 0,
		maxEntryBytes: 0,
	})
	await store.purge('A')
	expect(await store.outbox!('A', (state) => state.entries.map((entry) => entry.id))).toEqual([
		'one',
	])
	expect(await store.outbox!('B', (state) => state.entries)).toEqual([])
	await expect(
		store.outbox!('A', (state) => {
			state.entries.length = 0
			throw new Error('abort')
		}),
	).rejects.toThrow('abort')
	expect(await store.outbox!('A', (state) => state.entries)).toHaveLength(1)
	const escaped = await store.outbox!('A', (state) => state.entries)
	escaped.length = 0
	expect(await store.outbox!('A', (state) => state.entries)).toHaveLength(1)
})

test('conformance rejects a driver that drops queued writes', async () => {
	const { checkPersistence } = await import('../src/sync')
	const base = memoryAdapter()
	await expect(
		checkPersistence({
			...base,
			outbox: async (_scope, change) => change({ entries: [], failed: [], held: false }),
		}),
	).rejects.toThrow('outbox')
})

test('conformance rejects an outbox driver that ignores record selection', async () => {
	const base = memoryAdapter()
	const driver = {
		...base,
		outbox: async <T>(scope: string, change: (state: import('../src/sync').SyncOutboxState) => T) =>
			base.outbox!(scope, change),
	}
	await expect(checkPersistence(driver)).rejects.toThrow('selection')
})
