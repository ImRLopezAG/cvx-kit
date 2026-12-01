// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import type { SyncPersistence } from '../src/sync'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'

for (const kind of storageKinds) {
	test(`${kind}: an old empty read cannot retire a caller admitted after its commit`, async () => {
		const storage = await testStorage(kind),
			callerOwner = {}
		let pause = false,
			entered!: () => void,
			release!: () => void,
			calls = 0,
			outcome = 'pending'
		const hit = new Promise<void>((resolve) => {
			entered = resolve
		})
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const adapter: SyncPersistence = {
			...storage.store,
			async outbox(scope, change, select) {
				const answer = await storage.store.outbox!(scope, change, select)
				if (pause) {
					pause = false
					entered()
					await gate
				}
				return answer
			},
		}
		const config = {
			storage: adapter,
			callerOwner,
			scope: 'late-read',
			online: () => false,
			ledger: <T>(action: () => Promise<T>) => action(),
			execute: async () => {
				calls++
				return 'native result'
			},
		}
		const definition: DeliveryDefinition = {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		}
		const a = deliveryQueue(config)
		a.register('write', definition)
		await a.flush()
		pause = true
		const b = deliveryQueue(config)
		b.register('write', definition)
		await hit
		const reply = a.enqueue('write', 'x:write', {})
		void reply.then(
			(value) => {
				outcome = String(value)
			},
			(cause) => {
				outcome = String(cause)
			},
		)
		await a.flush()
		await a.close()
		release()
		await b.flush()
		expect.soft(outcome).toBe('pending')
		expect(await storage.store.outbox!('late-read', (state) => state.entries.length)).toBe(1)
		await b.close()
		const c = deliveryQueue({ ...config, online: () => true })
		c.register('write', definition)
		await c.flush()
		await expect(reply).resolves.toBe('native result')
		expect(calls).toBe(1)
		await c.close()
		await storage.cleanup()
	})
}

for (const kind of storageKinds) {
	test(`${kind}: close consumes peer removal witnessed before close without a later read`, async () => {
		const storage = await testStorage(kind)
		const config = {
			storage: storage.store,
			scope: 'preclose-removal',
			online: () => false,
			ledger: <T>(action: () => Promise<T>) => action(),
			execute: async () => 'native result',
		}
		const definition: DeliveryDefinition = {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		}
		const a = deliveryQueue(config)
		a.register('write', definition)
		await a.flush()
		const reply = a.enqueue('write', 'x:write', {})
		void reply.catch(() => {})
		await a.flush()
		const b = deliveryQueue({ ...config, online: () => true })
		b.register('write', definition)
		await b.flush()
		expect(await storage.store.outbox!('preclose-removal', (state) => state.entries.length)).toBe(0)
		await a.close()
		await expect(reply).rejects.toThrow('Write retired without a local native result')
		await b.close()
		await storage.cleanup()
	})
}
