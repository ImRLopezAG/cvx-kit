import { test, expect } from 'vite-plus/test'
import { storageKinds, testStorage } from './fixture-sync/stores'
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

test.each(storageKinds)(
	'online flush settles every pre-existing caller after peer removal: %s',
	async (kind) => {
		const fixture = await testStorage(kind)
		let online = false
		const settled = new Set<string>()
		const queue = writeQueue({
			scope: 'invariant',
			storage: fixture.store,
			durable: false,
			manifest,
			options: {},
			online: () => online,
			ledger: (action) => action(),
			confirmed: () => {},
			execute: async (_name, args) => {
				if (args.id === 'expired') throw new Error('SYNC_WRITE_EXPIRED')
				return null
			},
			activate: (_entry, answer) => answer(),
		})
		await queue.ready
		const calls = ['expired', 'accepted', 'queued'].map((id) =>
			queue.enqueue('patch', { id, name: 'x' }).then(
				() => {
					settled.add(id)
					return 'fulfilled'
				},
				() => {
					settled.add(id)
					return 'rejected'
				},
			),
		)
		await queue.flush()
		await fixture.store.outbox!('invariant', (state) => {
			state.entries = state.entries.slice(2)
		})
		online = true
		await queue.flush()
		await Promise.resolve()
		expect([...settled].sort()).toEqual(['accepted', 'expired', 'queued'])
		expect(await Promise.all(calls)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
		expect(queue.state().pendingCount).toBe(0)
		expect(queue.state().failed.map((entry) => entry.originalArgs.id)).toEqual(['expired'])
		queue.close()
		await fixture.cleanup()
	},
)
