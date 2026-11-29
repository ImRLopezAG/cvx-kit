import { test, expect } from 'vite-plus/test'
import { writeQueue } from '../src/sync/write-queue'
import { createMemoryPersistence } from '../src/sync/persistence'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { storageKinds, testStorage } from './fixture-sync/stores'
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
test.each(storageKinds)(
	'durable hold seen by claim stops replay in peer without channel: %s',
	async (kind) => {
		const storage = await testStorage(kind),
			store = storage.store
		let online = false
		const sent: any[] = []
		const q = writeQueue({
			scope: 'A',
			storage: store,
			durable: false,
			manifest,
			options: {},
			online: () => online,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async (name, args) => {
				sent.push(args)
				return null
			},
			activate: (_entry, answer) => answer(),
		})
		await q.ready
		const pending = q.enqueue('patch', { id: 'a', name: 'x' }).catch((e) => e)
		await q.flush()
		const peer = writeQueue({
			scope: 'A',
			storage: store,
			durable: false,
			manifest,
			options: {},
			online: () => false,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async () => null,
			activate: (_entry, answer) => answer(),
		})
		await peer.ready
		peer.hold()
		await peer.flush()
		online = true
		await q.flush()
		q.close()
		peer.close()
		await pending
		await storage.cleanup()
		expect(sent).toHaveLength(0)
	},
)
