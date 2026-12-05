// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { createKit, openedScopeRegistry } from '../src/sync'
import type { SyncInvalidation, SyncInvalidationChannel } from '../src/sync/channel'
import type { SyncPersistence } from '../src/sync/persistence'
import { deliveryQueue } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'

// Every adapter keeps one retirement row; both delivery orders stay covered.
for (const [delivered, kinds] of [
	[false, ['memory', 'indexeddb']],
	[true, ['node', 'expo']],
] as const)
	test.each(kinds)(
		`%s reserved send ${delivered ? 'is fenced after retirement delivery' : 'is fenced before retirement delivery'}`,
		async (kind) => {
			const fixture = await testStorage(kind)
			const scope = 'prod:old'
			const listeners = new Set<(message: SyncInvalidation) => void>()
			const messages: SyncInvalidation[] = []
			const channel: SyncInvalidationChannel = {
				publish(message) {
					messages.push(message)
				},
				subscribe(listener) {
					listeners.add(listener)
					return () => {
						listeners.delete(listener)
					}
				},
			}
			let armed = true,
				retired = false,
				calls = 0
			const cleaner = openedScopeRegistry({ adapter: fixture.store, deployment: 'prod', channel })
			const raw = fixture.store
			const intercept = (driver: SyncPersistence): SyncPersistence => ({
				...driver,
				withScopeEpoch: (scope, epoch) => intercept(raw.withScopeEpoch!(scope, epoch)),
				async outbox(id, change, selection) {
					let sent = false
					const result = await driver.outbox!(
						id,
						(state) => {
							const value = change(state)
							sent = state.entries.some((entry) => 'delivery' in entry && entry.delivery === 'sent')
							return value
						},
						selection,
					)
					if (armed && sent) {
						armed = false
						expect(await cleaner.purgeOtherScopes({ keep: 'prod:new' })).toEqual({
							purged: [scope],
							superseded: [],
						})
						retired = true
						if (delivered)
							for (const message of messages.splice(0))
								for (const listener of listeners) listener(message)
					}
					return result
				},
			})
			const storage = intercept(raw)
			const registry = openedScopeRegistry({ adapter: storage, deployment: 'prod', channel })
			const kit = createKit({
				adapter: registry.adapter,
				scope,
				channel,
				client: {
					onUpdate(_ref, _args, yes) {
						queueMicrotask(() => yes([]))
						const stop = () => {}
						return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
					},
					async mutation(ref) {
						expect(retired).toBe(true)
						calls++
						// SAFETY: the only declared mutation returns null.
						return null as FunctionReturnType<typeof ref>
					},
				},
			})
			const collection = kit.collection({
				id: 'notes',
				query: makeFunctionReference<'query', {}, { _id: string }[]>('notes:list'),
				mutations: { write: makeFunctionReference<'mutation', {}, null>('notes:write') },
			})
			try {
				await collection.preload()
				await collection.utils.awaitSync()
				await collection.mutations.write({}).catch(() => {})
				expect(retired).toBe(true)
				expect(calls).toBe(0)
				expect(await raw.outbox!(scope, (state) => state.entries)).toEqual([])
				expect(await raw.pending(scope)).toContain(null)
				// Once the retirement notification arrives, no subsequent handoff is admitted.
				for (const message of messages.splice(0))
					for (const listener of listeners) listener(message)
				expect(collection.utils.getState().status).toBe('closed')
				await expect(collection.mutations.write({})).rejects.toThrow()
				expect(calls).toBe(0)
			} finally {
				await kit.close()
				registry.close()
				cleaner.close()
				await fixture.cleanup()
			}
		},
	)

// A native result contains an uncloneable Promise and must stay outside the
// serializable outbox transaction result, without awaiting server settlement.
test.each(storageKinds)('%s guarded handoff retains an unresolved native call', async (kind) => {
	const fixture = await testStorage(kind)
	const registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'prod' })
	let finish!: () => void
	const native = {
		promise: new Promise<void>((resolve) => {
			finish = resolve
		}),
	}
	let calls = 0
	try {
		const returned = await registry.adapter.handoff!('prod:viewer', () => {
			calls++
			return native
		})
		expect(returned).toBe(native)
		expect(calls).toBe(1)
		finish()
		await returned.promise
	} finally {
		registry.close()
		await fixture.cleanup()
	}
})

test.each(storageKinds)(
	'%s post-invocation transaction abort does not resend native work',
	async (kind) => {
		const fixture = await testStorage(kind)
		let calls = 0,
			aborted = false
		let finish!: (value: null) => void
		const native = new Promise<null>((resolve) => {
			finish = resolve
		})
		const intercept = (driver: SyncPersistence): SyncPersistence => ({
			...driver,
			withScopeEpoch: (scope, epoch) => intercept(fixture.store.withScopeEpoch!(scope, epoch)),
			outbox: (scope, change, selection) =>
				driver.outbox!(
					scope,
					(state) => {
						const before = calls
						const result = change(state)
						if (!aborted && calls > before) {
							aborted = true
							throw new Error('injected commit failure after native invocation')
						}
						return result
					},
					selection,
				),
		})
		const registry = openedScopeRegistry({ adapter: intercept(fixture.store), deployment: 'prod' })
		const queue = deliveryQueue({
			storage: registry.adapter,
			scope: 'prod:viewer',
			online: () => true,
			ledger: (run) => run(),
			retryMs: 100000,
			execute: async () => {
				calls++
				return native
			},
		})
		queue.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		try {
			await queue.flush()
			const result = queue.enqueue('write', 'notes:write', {})
			await expect.poll(() => aborted).toBe(true)
			expect(calls).toBe(1)
			const retry = queue.retry()
			finish(null)
			await retry
			await expect(result).resolves.toBe(null)
			expect(calls).toBe(1)
			expect(await fixture.store.outbox!('prod:viewer', (state) => state.entries)).toEqual([])
		} finally {
			finish(null)
			await queue.close()
			registry.close()
			await fixture.cleanup()
		}
	},
)
