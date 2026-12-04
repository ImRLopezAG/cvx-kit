// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { createKit, createMemoryInvalidationChannel } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'

test.each(storageKinds)(
	'%s cleanup retires an open old scope before late rows or writes',
	async (kind) => {
		const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
		const fixture = await testStorage(kind)
		const channel = createMemoryInvalidationChannel()
		const registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'test', channel })
		let receive!: (rows: { _id: string }[]) => void
		let calls = 0
		const kit = createKit({
			adapter: registry.adapter,
			channel,
			scope: 'test:old',
			client: {
				onUpdate(_q, _args, yes) {
					receive = yes
					queueMicrotask(() => yes([{ _id: 'private' }]))
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
				mutation: async (ref) => {
					calls++
					// SAFETY: this transport only accepts the declared null-returning mutation.
					return null as FunctionReturnType<typeof ref>
				},
			},
		})
		const c = kit.collection({
			id: 'old',
			query: makeFunctionReference<'query', {}, { _id: string }[]>('scope:rows'),
			mutations: { write: makeFunctionReference<'mutation', {}, null>('scope:write') },
		})
		const derived = createLiveQueryCollection((q) => q.from({ row: c }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await c.preload()
			await derived.preload()
			await c.utils.awaitSync()
			expect(c.toArray).toHaveLength(1)
			expect(derived.toArray).toHaveLength(1)
			await registry.purgeOtherScopes({ keep: 'test:new' })
			expect(c.utils.getState().status).toBe('closed')
			expect(c.toArray).toEqual([])
			expect(derived.toArray).toEqual([])
			receive([{ _id: 'late-private' }])
			await expect(c.mutations.write({})).rejects.toThrow()
			expect(calls).toBe(0)
			expect(await fixture.store.entries('test:old')).toEqual([])
			expect(await fixture.store.pending('test:old')).toContain(null)
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			registry.close()
			await fixture.cleanup()
		}
	},
)
