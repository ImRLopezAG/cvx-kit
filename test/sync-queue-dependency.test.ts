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

test.each(['queued', 'sending', 'result-saved', 'confirming', 'removed'] as const)(
	'dependent admitted while parent is %s uses real id',
	async (stage) => {
		const store = createMemoryPersistence(),
			sent: any[] = []
		const send = deferred(),
			refresh = deferred()
		let online = stage !== 'queued',
			started = false,
			confirming = false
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
				sent.push({ name, args })
				if (name === 'insert') {
					started = true
					await send.promise
					return 'real-id'
				}
				return null
			},
			activate: async (entry, answer) => {
				const result = await answer()
				if (entry.name === 'insert') {
					confirming = true
					await refresh.promise
				}
				return result
			},
		})
		await q.ready
		const a = q.enqueue('insert', { name: 'new' }, { clientKey: 'sync:local:all-stages' })
		await (online ? expect.poll(() => started).toBe(true) : q.flush())
		if (stage === 'result-saved' || stage === 'confirming' || stage === 'removed') {
			send.resolve()
			await expect.poll(() => confirming).toBe(true)
		}
		if (stage === 'removed') {
			refresh.resolve()
			await a
		}
		const b = q.enqueue('patch', { id: 'sync:local:all-stages', name: 'later' })
		const outcome = b.catch((e) => e)
		await expect.poll(() => q.state().pending.every((x) => x.status !== 'saving')).toBe(true)
		online = true
		send.resolve()
		refresh.resolve()
		await q.flush()
		await a
		expect(await outcome).toBe(null)
		expect(sent.at(-1).args.id).toBe('real-id')
		q.close()
	},
)
