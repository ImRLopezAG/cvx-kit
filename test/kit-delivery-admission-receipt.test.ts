// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue } from '../src/sync/delivery'
import type { SyncPersistence } from '../src/sync'
import { testStorage } from './fixture-sync/stores'

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((yes) => {
		resolve = yes
	})
	return { promise, resolve }
}
function observe(promise: Promise<unknown>) {
	let status = 'pending'
	void promise.then(
		() => {
			status = 'resolved'
		},
		() => {
			status = 'rejected'
		},
	)
	return () => status
}
// Admission is shared outbox logic; one adapter.
for (const kind of ['memory'] as const) {
	for (const closeDuringAdmission of [false, true])
		test(`${kind}: stored waits for durable admission while confirmation stays pending, close=${closeDuringAdmission}`, async () => {
			const fixture = await testStorage(kind),
				entered = deferred<void>(),
				release = deferred<void>()
			let pause = false
			const adapter: SyncPersistence = {
				...fixture.store,
				async outbox(scope, change, select) {
					if (pause) {
						pause = false
						entered.resolve()
						await release.promise
					}
					return fixture.store.outbox!(scope, change, select)
				},
			}
			const q = deliveryQueue({
				storage: adapter,
				scope: 'receipt',
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
			})
			q.register('write', {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => false,
				confirmed() {},
			})
			try {
				await q.flush()
				pause = true
				const reply = q.enqueue('write', 'x:write', {})
				const native = observe(reply)
				expect(reply.stored).toBeInstanceOf(Promise)
				const stored = observe(reply.stored)
				await entered.promise
				expect(stored()).toBe('pending')
				expect(await fixture.store.outbox!('receipt', (state) => state.entries)).toHaveLength(0)
				const closing = closeDuringAdmission ? q.close() : undefined
				release.resolve()
				await reply.stored
				await closing
				expect(await fixture.store.outbox!('receipt', (state) => state.entries)).toHaveLength(1)
				expect(native()).toBe('pending')
				await q.purge()
				await expect(reply.stored).resolves.toBeUndefined()
			} finally {
				release.resolve()
				await q.close()
				await fixture.cleanup()
			}
		})
	for (const failure of ['storage', 'bounds', 'hold', 'purge', 'closed', 'unregistered'] as const)
		test(`${kind}: stored rejects ${failure} admission`, async () => {
			const fixture = await testStorage(kind),
				entered = deferred<void>(),
				release = deferred<void>()
			let pause = false
			const adapter: SyncPersistence = {
				...fixture.store,
				async outbox(scope, change, select) {
					if (pause) {
						pause = false
						entered.resolve()
						await release.promise
						if (failure === 'storage') throw new Error('admission unavailable')
					}
					return fixture.store.outbox!(scope, change, select)
				},
			}
			const q = deliveryQueue({
				storage: adapter,
				scope: 'receipt',
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
				maxEntries: failure === 'bounds' ? 0 : 100,
			})
			q.register('write', {
				targets: new Set(['rows']),
				activate: (_args, _id, answer) => answer(),
				landed: async () => false,
				confirmed() {},
			})
			try {
				await q.flush()
				if (failure === 'closed') await q.close()
				else if (failure !== 'unregistered') pause = true
				const reply = q.enqueue(failure === 'unregistered' ? 'missing' : 'write', 'x:write', {})
				void reply.catch(() => {})
				expect(reply.stored).toBeInstanceOf(Promise)
				void reply.stored.catch(() => {})
				if (pause || !['closed', 'unregistered'].includes(failure)) {
					await entered.promise
					if (failure === 'hold') q.hold()
					if (failure === 'purge') q.beginPurge()
				}
				release.resolve()
				await expect(reply.stored).rejects.toBeInstanceOf(Error)
				if (failure === 'purge') await q.purge()
				expect(await fixture.store.outbox!('receipt', (state) => state.entries)).toHaveLength(0)
			} finally {
				release.resolve()
				await q.close()
				await fixture.cleanup()
			}
		})
}
