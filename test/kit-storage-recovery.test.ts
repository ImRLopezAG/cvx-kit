// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, type KitClient } from '../src/sync'
import { PersistenceUnavailableError } from '../src/sync/unavailable'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('storage:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('storage:write')
test.each(storageKinds)(
	'%s exposes storage-unavailable writes and clears it after recovery',
	async (kind) => {
		const fixture = await testStorage(kind)
		const kit = createKit({
			scope: 'a',
			adapter: fixture.store,
			client: {
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([{ _id: 'row' }]))
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'row' }] })
				},
				// SAFETY: this fixture executes only storage:write, whose return is null.
				mutation: (async () => null) as NonNullable<KitClient['mutation']>,
			},
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		try {
			await rows.preload()
			await rows.utils.flushWrites()
			const outbox = vi
				.spyOn(fixture.store, 'outbox')
				.mockRejectedValue(
					new PersistenceUnavailableError(
						'unavailable',
						'Storage unavailable; retry when available',
					),
				)
			await expect(rows.mutations.write()).rejects.toThrow('Storage unavailable')
			const unavailable = rows.utils.getWriteState().storageUnavailable
			outbox.mockRestore()
			expect(unavailable).toBe(true)
			await rows.utils.retryPersistence()
			expect(rows.utils.getWriteState().storageUnavailable).toBe(false)
		} finally {
			await kit.close()
			await fixture.cleanup()
		}
	},
)
