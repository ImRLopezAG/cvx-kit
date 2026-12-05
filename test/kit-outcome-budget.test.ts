// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { deliveryQueue, type DeliveryDefinition, type DeliveryWrite } from '../src/sync/delivery'
import { testStorage } from './fixture-sync/stores'
const definition: DeliveryDefinition = {
	targets: new Set(['rows']),
	activate: (_a, _i, answer) => answer(),
	landed: async () => undefined,
	confirmed() {},
}
// Budgets are enforced by the delivery queue over the shared outbox contract (adapters are
// proved in test/sync-*); each case runs on one adapter and the adapters rotate across cases.
for (const kind of ['node'] as const)
	test(`${kind}: oversized abandoned replies do not block admission; local caller keeps real result`, async () => {
		const fixture = await testStorage(kind),
			large = 'x'.repeat(900000)
		await fixture.store.outbox!('A', (s) => {
			for (let n = 0; n < 10; n++) {
				const row: DeliveryWrite = {
					id: 'old-' + n,
					delivery: 'queued',
					collectionId: 'rows',
					targets: ['rows'],
					issuedBy: 'gone',
					name: 'x:write',
					args: '{}',
					fingerprint: 'rows\nwrite',
					createdAt: Date.now() + n,
				}
				s.entries.push(row)
			}
		})
		const q = deliveryQueue({
			storage: fixture.store,
			scope: 'A',
			retainOutcomes: true,
			online: () => true,
			ledger: async (f) => f(),
			execute: async () => large,
			maxEntries: 1,
			maxBytes: 10000,
		})
		q.register('rows\nwrite', definition)
		try {
			await q.flush()
			const saved = await fixture.store.outbox!('A', (s) => s.entries)
			expect(saved).toHaveLength(10)
			expect(saved.every((r) => r.settled?.unknown && !r.settled.result)).toBe(true)
			const own = q.enqueue('rows\nwrite', 'x:write', {})
			void own.catch(() => {})
			await expect(own.stored).resolves.toBeUndefined()
			await expect(own).resolves.toBe(large)
			await expect.poll(() => q.state().pendingCount).toBe(0)
		} finally {
			q.closeStoredCallers()
			await q.close()
			await fixture.cleanup()
		}
	})
for (const kind of ['indexeddb'] as const)
	test(`${kind}: retained outcomes evict oldest by count and total bytes`, async () => {
		const fixture = await testStorage(kind)
		const q = deliveryQueue({
			storage: fixture.store,
			scope: 'A',
			retainOutcomes: true,
			online: () => false,
			ledger: async (f) => f(),
			execute: async () => null,
		})
		try {
			const at = Date.now()
			await fixture.store.outbox!('A', (s) => {
				for (let n = 0; n < 105; n++)
					s.entries.push({
						id: 'count-' + n,
						issuedBy: 'gone',
						name: 'x:write',
						args: '{}',
						fingerprint: 'rows\nwrite',
						createdAt: at,
						settled: { at: at + n, result: 'null' },
					})
			})
			await q.prepare()
			let saved = await fixture.store.outbox!('A', (s) => s.entries)
			expect(saved).toHaveLength(100)
			expect(saved[0].id).toBe('count-5')
			await fixture.store.outbox!('A', (s) => {
				s.entries = []
				for (let n = 0; n < 40; n++)
					s.entries.push({
						id: 'bytes-' + n,
						issuedBy: 'gone',
						name: 'x:write',
						args: '{}',
						fingerprint: 'rows\nwrite',
						createdAt: at,
						settled: { at: at + n, result: JSON.stringify('x'.repeat(40000)) },
					})
			})
			await q.close()
			const reloaded = deliveryQueue({
				storage: fixture.store,
				scope: 'A',
				retainOutcomes: true,
				online: () => false,
				ledger: async (f) => f(),
				execute: async () => null,
			})
			await reloaded.prepare()
			await reloaded.close()
			saved = await fixture.store.outbox!('A', (s) => s.entries)
			expect(saved.length).toBeLessThan(40)
			expect(new TextEncoder().encode(JSON.stringify(saved)).byteLength).toBeLessThanOrEqual(
				1024 * 1024,
			)
			expect(saved.at(-1)?.id).toBe('bytes-39')
			expect(saved[0].id).not.toBe('bytes-0')
		} finally {
			q.closeStoredCallers()
			await q.close()
			await fixture.cleanup()
		}
	})
for (const kind of ['expo'] as const)
	test(`${kind}: oversized peer reply becomes unknown, never a fabricated server rejection`, async () => {
		const fixture = await testStorage(kind)
		let now = Date.now()
		vi.spyOn(Date, 'now').mockImplementation(() => now)
		const config = {
			scope: 'A',
			retainOutcomes: true,
			ledger: async <T>(f: () => Promise<T>) => f(),
		}
		const issuer = deliveryQueue({
			...config,
			storage: { ...fixture.store, channel: undefined },
			online: () => false,
			execute: async () => null,
		})
		const peer = deliveryQueue({
			...config,
			storage: { ...fixture.store, channel: undefined },
			online: () => true,
			execute: async () => 'x'.repeat(900000),
		})
		issuer.register('rows\nwrite', definition)
		peer.register('rows\nwrite', definition)
		try {
			const reply = issuer.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			await issuer.close()
			await peer.flush()
			expect(await fixture.store.outbox!('A', (s) => s.entries[0].settled?.unknown)).toBe(true)
			now += 5 * 60000 + 1
			await peer.flush()
			await expect(reply).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
			expect(peer.state().pendingCount).toBe(0)
		} finally {
			vi.restoreAllMocks()
			issuer.closeStoredCallers()
			peer.closeStoredCallers()
			await issuer.close()
			await peer.close()
			await fixture.cleanup()
		}
	})
for (const [kind, retainDiagnostics, detached] of [
	['memory', true, true],
	['node', false, false],
] as const)
	test(`${kind}: oversized peer rejection reports unknown and bounds diagnostics (${retainDiagnostics}, detached=${detached})`, async () => {
		const fixture = await testStorage(kind)
		let now = Date.now()
		vi.spyOn(Date, 'now').mockImplementation(() => now)
		const config = {
			scope: 'A',
			retainOutcomes: true,
			ledger: async <T>(f: () => Promise<T>) => f(),
			failedMaxEntries: retainDiagnostics ? 100 : 0,
		}
		const issuer = deliveryQueue({
			...config,
			storage: { ...fixture.store, channel: undefined },
			online: () => false,
			execute: async () => null,
		})
		const rejection = Object.assign(new Error('x'.repeat(900000)), {
			code: 'APP_NO',
			data: { detail: 'x'.repeat(900000) },
		})
		const peer = deliveryQueue({
			...config,
			storage: { ...fixture.store, channel: undefined },
			online: () => true,
			execute: async () => {
				throw rejection
			},
			maxEntries: 1,
			maxBytes: 10000,
		})
		issuer.register('rows\nwrite', definition)
		peer.register('rows\nwrite', definition)
		try {
			const reply = issuer.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			if (detached) await issuer.close()
			await peer.flush()
			const saved = await fixture.store.outbox!('A', (s) => s.failed)
			expect(saved).toHaveLength(1)
			expect(saved[0].settled?.unknown).toBe(true)
			expect(new TextEncoder().encode(saved[0].message).byteLength).toBeLessThanOrEqual(4096)
			const own = peer.enqueue('rows\nwrite', 'x:write', {})
			void own.catch(() => {})
			await expect(own.stored).resolves.toBeUndefined()
			await expect(own).rejects.toBe(rejection)
			now += 5 * 60000 + 1
			await peer.flush()
			await expect(reply).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
		} finally {
			vi.restoreAllMocks()
			issuer.closeStoredCallers()
			peer.closeStoredCallers()
			await issuer.close()
			await peer.close()
			await fixture.cleanup()
		}
	})
for (const kind of ['indexeddb'] as const)
	test(`${kind}: evicted peer rejection never substitutes its diagnostic for a native reply`, async () => {
		const fixture = await testStorage(kind)
		let block = false,
			release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const issuerStore = {
			...fixture.store,
			channel: undefined,
			outbox: async <T>(...args: Parameters<NonNullable<typeof fixture.store.outbox<T>>>) => {
				if (block) await gate
				return fixture.store.outbox!(...args)
			},
		}
		const config = {
			scope: 'A',
			retainOutcomes: true,
			ledger: async <T>(f: () => Promise<T>) => f(),
		}
		const issuer = deliveryQueue({
			...config,
			storage: issuerStore,
			online: () => false,
			execute: async () => null,
		})
		const peer = deliveryQueue({
			...config,
			storage: { ...fixture.store, channel: undefined },
			online: () => true,
			execute: async () => {
				throw Object.assign(new Error('real rejection'), { code: 'APP_NO' })
			},
		})
		issuer.register('rows\nwrite', definition)
		peer.register('rows\nwrite', definition)
		try {
			const reply = issuer.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			await issuer.close()
			block = true
			await peer.flush()
			await fixture.store.outbox!('A', (s) => {
				for (let n = 0; n < 100; n++)
					s.entries.push({
						id: 'new-' + n,
						name: 'x:other',
						args: '{}',
						fingerprint: 'other',
						createdAt: Date.now(),
						issuedBy: 'gone',
						settled: { at: Date.now() + n + 1, result: 'null' },
					})
			})
			await peer.flush()
			expect(await fixture.store.outbox!('A', (s) => s.failed[0].settled)).toBeUndefined()
			block = false
			release()
			await expect(reply).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
		} finally {
			block = false
			release()
			issuer.closeStoredCallers()
			peer.closeStoredCallers()
			await issuer.close()
			await peer.close()
			await fixture.cleanup()
		}
	})
