// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, openedScopeRegistry, type KitClient } from '../src/sync'
import { bindScopePersistence } from '../src/sync/opened-scopes'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('retired:rows')
const client: KitClient = {
	onUpdate(_ref, _args, receive) {
		queueMicrotask(() => receive([{ _id: 'server' }]))
		const stop = () => {}
		return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'server' }] })
	},
}
test.each(storageKinds)(
	'%s A → B → A reactivates the same registry without reviving old sessions',
	async (kind) => {
		const fixture = await testStorage(kind)
		const registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
		const kit = createKit({
			client,
			scope: null,
			adapter: registry.adapter,
			beforeScope: async (scope) => {
				await registry.purgeOtherScopes({ keep: scope })
				await registry.activate(scope)
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await rows.preload()
			await derived.preload()
			await kit.setScope('a')
			await rows.utils.awaitSync()
			const epoch = await registry.adapter.scopeEpoch!('a')
			const oldSession = bindScopePersistence(registry.adapter, 'a')
			await kit.setScope('b')
			await rows.utils.awaitSync()
			await kit.setScope('a')
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['server'])
			expect(await registry.adapter.scopeEpoch!('a')).toBeGreaterThan(epoch)
			await expect(oldSession.write('a', 'late', 'old')).rejects.toThrow('retired')
			await expect(
				oldSession.outbox!('a', (state) => {
					state.held = true
				}),
			).rejects.toThrow('retired')
			expect(await fixture.store.read('a', 'late')).toBeUndefined()
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close().catch(() => {})
			registry.close()
			await fixture.cleanup()
		}
	},
)
