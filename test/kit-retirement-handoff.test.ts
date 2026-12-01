// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { createKit, openedScopeRegistry } from '../src/sync'
import type { SyncInvalidation, SyncInvalidationChannel } from '../src/sync/channel'
import type { SyncPersistence } from '../src/sync/persistence'
import { storageKinds, testStorage } from './fixture-sync/stores'

for (const delivered of [false, true])
	test.each(storageKinds)(
		`%s reserved send ${delivered ? 'is fenced after retirement delivery' : 'may reach SDK before retirement delivery'}`,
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
				expect(calls).toBe(delivered ? 0 : 1)
				expect(await raw.outbox!(scope, (state) => state.entries)).toEqual([])
				expect(await raw.pending(scope)).toContain(null)
				// Once the retirement notification arrives, no subsequent handoff is admitted.
				for (const message of messages.splice(0))
					for (const listener of listeners) listener(message)
				expect(collection.utils.getState().status).toBe('closed')
				await expect(collection.mutations.write({})).rejects.toThrow()
				expect(calls).toBe(delivered ? 0 : 1)
			} finally {
				await kit.close()
				registry.close()
				cleaner.close()
				await fixture.cleanup()
			}
		},
	)
