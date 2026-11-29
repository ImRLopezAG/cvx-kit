import { test, expect } from 'vite-plus/test'
import { writeQueue } from '../src/sync/write-queue'
import { createMemoryPersistence } from '../src/sync/persistence'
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
function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((r) => (resolve = r))
	return { promise, resolve }
}
test('peer completion after token expiry settles originating caller as failure', async () => {
	const store = createMemoryPersistence()
	let online = false
	let send = false
	const q = writeQueue({
		scope: 'A',
		storage: store,
		durable: false,
		manifest,
		options: { retryMs: 100000 },
		online: () => online,
		ledger: (f) => f(),
		confirmed: () => {},
		execute: async () => {
			send = true
			throw new Error('SYNC_WRITE_EXPIRED')
		},
		activate: (_entry, answer) => answer(),
	})
	await q.ready
	let settled = false
	const pending = q
		.enqueue('patch', { id: 'a', name: 'x' })
		.finally(() => {
			settled = true
		})
		.catch((e) => e)
	await q.flush()
	await store.outbox!('A', (s) => {
		s.entries = []
	})
	online = true
	await q.flush().catch(() => {})
	await Promise.resolve()
	const snapshot = q.state()
	const beforeClose = settled
	q.close()
	await pending
	expect(send).toBe(true)
	expect({
		settledBeforeClose: beforeClose,
		pending: snapshot.pendingCount,
		failed: snapshot.failed.length,
	}).toMatchObject({ settledBeforeClose: true, failed: 1 })
})
