// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, type KitClient } from '../src/sync'
import { PersistenceUnavailableError } from '../src/sync/unavailable'
import { testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('storage:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('storage:write')
// The adapter call is mocked to fail, so each case needs only one real adapter underneath.
test.each(['memory'] as const)(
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
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		try {
			await rows.preload()
			await derived.preload()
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
			expect(rows.toArray.map((row) => row._id)).toEqual(['row'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['row'])
		} finally {
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			await fixture.cleanup()
		}
	},
)

test.each(['indexeddb'] as const)(
	'%s setScope verifies same and changed scope storage before success',
	async (kind) => {
		const fixture = await testStorage(kind)
		const kit = createKit({
			adapter: fixture.store,
			scope: 'a',
			client: {
				// SAFETY: this fixture executes only storage:write, whose return is null.
				mutation: (async () => null) as NonNullable<KitClient['mutation']>,
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([{ _id: 'row' }]))
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'row' }] })
				},
			},
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
		const dependent = derived.subscribeChanges(() => {})
		await rows.preload()
		await derived.preload()
		await rows.utils.flushWrites()
		const pending = vi
			.spyOn(fixture.store, 'pending')
			.mockRejectedValue(new PersistenceUnavailableError('unavailable', 'Storage unavailable'))
		try {
			await expect(kit.setScope('a')).rejects.toThrow('Storage unavailable')
			expect(rows.toArray.map((row) => row._id)).toEqual(['row'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['row'])
			expect(rows.utils.getState().status).toBe('live')
			expect(rows.utils.getWriteState().storageUnavailable).toBe(true)
			await expect(rows.mutations.write()).rejects.toThrow('Storage unavailable')
			pending.mockRestore()
			await rows.utils.retryPersistence()
			expect(rows.utils.getWriteState().storageUnavailable).toBe(false)
			expect(rows.toArray.map((row) => row._id)).toEqual(['row'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['row'])
			await kit.setScope('a')
			const denied = vi
				.spyOn(fixture.store, 'pending')
				.mockRejectedValue(new PersistenceUnavailableError('unavailable', 'Storage unavailable'))
			try {
				await expect(kit.setScope('b')).rejects.toThrow('Storage unavailable')
				expect(rows.toArray).toEqual([])
			} finally {
				denied.mockRestore()
			}
			await kit.setScope('b')
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['row'])
			expect(derived.toArray.map((row) => row._id)).toEqual(['row'])
		} finally {
			pending.mockRestore()
			await rows.utils.retryPersistence().catch(() => {})
			dependent.unsubscribe()
			await derived.cleanup()
			await kit.close()
			await fixture.cleanup()
		}
	},
)
