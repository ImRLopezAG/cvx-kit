import { test, expect } from 'vite-plus/test'
import { writeFileSync } from 'node:fs'
import { writeQueue } from '../src/sync/write-queue'
import { createMemoryPersistence } from '../src/sync/persistence'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
const definition = {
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
const manifest = unsafeTrustGeneratedSyncManifest({ patch: definition })
test('replay storage visits only a bounded number of records per write', async () => {
	const results = []
	for (const n of [1, 10, 100, 1000]) {
		const base = createMemoryPersistence()
		const createdAt = Date.now()
		await base.outbox!('A', (s) => {
			s.entries = Array.from({ length: n }, (_, i) => ({
				id: `${createdAt}:${i}`,
				name: 'patch',
				args: '{"id":"a","name":"x"}',
				createdAt,
				fingerprint: 'x',
			}))
		})
		let calls = 0,
			total = 0
		let online = false
		const storage = {
			...base,
			outbox: async (scope: any, change: any, select: any) =>
				base.outbox!(
					scope,
					(s) => {
						calls++
						total += s.entries.length
						return change(s)
					},
					select,
				),
		}
		const q = writeQueue({
			scope: 'A',
			storage,
			durable: false,
			manifest,
			options: {},
			online: () => online,
			ledger: (f) => f(),
			confirmed: () => {},
			execute: async () => null,
			activate: (_e, answer) => answer(),
		})
		await q.ready
		calls = 0
		total = 0
		online = true
		const start = performance.now()
		await q.flush()
		results.push({ n, calls, entriesVisited: total, ms: performance.now() - start })
		q.close()
		expect(total).toBeLessThanOrEqual(6 * n)
	}
	writeFileSync('/tmp/sync/review12/performance.json', JSON.stringify(results, null, 2))
})
