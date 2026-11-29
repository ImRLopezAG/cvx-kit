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
test('late dependency added during insert confirmation is rewritten', async () => {
	const store = createMemoryPersistence()
	const gate = deferred()
	let confirming = false
	const sent: any[] = []
	const q = writeQueue({
		scope: 'A',
		storage: store,
		durable: false,
		manifest,
		options: {},
		online: () => true,
		ledger: (f) => f(),
		confirmed: () => {},
		execute: async (name, args) => {
			sent.push({ name, args })
			return name === 'insert' ? 'real-id' : null
		},
		activate: async (entry, answer) => {
			const result = await answer()
			if (entry.name === 'insert') {
				confirming = true
				await gate.promise
			}
			return result
		},
	})
	await q.ready
	const a = q.enqueue('insert', { name: 'new' }, { clientKey: 'sync:local:a' })
	await expect.poll(() => confirming).toBe(true)
	const b = q.enqueue('patch', { id: 'sync:local:a', name: 'later' })
	await expect.poll(() => q.state().pendingCount).toBe(2)
	await expect.poll(() => q.state().pending.every((x) => x.status !== 'saving')).toBe(true)
	gate.resolve()
	await a
	await b
	await q.flush()
	q.close()
	expect(sent[1].args.id).toBe('real-id')
})
