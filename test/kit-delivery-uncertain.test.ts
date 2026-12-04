// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue } from '../src/sync/delivery'
import { testStorage } from './fixture-sync/stores'

for (const kind of ['memory'] as const)
	test(`${kind}: closed owner with an absent effect stays uncertain even when its server call commits later`, async () => {
		const storage = await testStorage(kind)
		let calls = 0,
			effects = 0,
			complete!: () => void
		const config = {
			storage: storage.store,
			scope: 'late-server',
			online: () => true,
			execute: async () => {
				calls++
				if (calls === 1)
					await new Promise<void>((resolve) => {
						complete = resolve
					})
				effects++
				return `result-${calls}`
			},
			ledger: <T>(action: () => Promise<T>) => action(),
			retryMs: 100000,
		}
		const definition = {
			targets: new Set(['rows']),
			activate: (
				_args: import('convex/server').DefaultFunctionArgs,
				_id: string,
				answer: () => Promise<import('convex/values').Value>,
			) => answer(),
			landed: async () => effects > 0,
			confirmed() {},
		}
		const a = deliveryQueue(config)
		a.register('write', definition)
		await a.flush()
		void a.enqueue('write', 'write', {}).catch(() => {})
		await expect.poll(() => calls).toBe(1)
		await a.close()
		await storage.store.outbox!('late-server', (state) => {
			for (const row of state.entries) row.leaseUntil = 0
		})
		const b = deliveryQueue(config)
		b.register('write', definition)
		await b.flush()
		expect(calls).toBe(1)
		expect(b.state().pending.map((row) => row.status)).toEqual(['uncertain'])
		complete()
		await expect.poll(() => effects).toBe(1)
		await b.retry()
		expect(calls).toBe(1)
		expect(effects).toBe(1)
		expect(b.state().pending).toEqual([])
		await b.close()
		await storage.cleanup()
	})

for (const kind of ['indexeddb'] as const)
	test(`${kind}: legacy sent proof metadata cannot authorize replay`, async () => {
		const storage = await testStorage(kind)
		const legacy = {
			id: 'legacy',
			name: 'x:write',
			args: '{}',
			fingerprint: 'write',
			createdAt: 1,
			clientKey: 'old-key',
			collectionId: 'rows',
			targets: ['rows'],
			delivery: 'sent' as const,
			sentBy: 'old-session',
			sentProof: 'old-proof',
		}
		await storage.store.outbox!('legacy', (state) => {
			state.entries.push(legacy)
		})
		let calls = 0
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'legacy',
			online: () => true,
			execute: async () => {
				calls++
				return null
			},
			ledger: (action) => action(),
		})
		q.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		await q.flush()
		expect(calls).toBe(0)
		expect(q.state().pending.map((row) => row.status)).toEqual(['uncertain'])
		await q.retryWrite('legacy')
		await q.flush()
		expect(calls).toBe(1)
		expect(q.state().pending).toEqual([])
		await q.close()
		await storage.cleanup()
	})
