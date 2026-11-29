// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb'
import { expect, test } from 'vite-plus/test'
import { checkPersistence } from '../src/sync'
import { createBrowserPersistence } from '../src/sync/browser'
import { ownedMarkers } from '../src/sync/ownership'

test('IndexedDB conforms, survives restart and fences cross-connection acknowledgements', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const first = await createBrowserPersistence({ indexedDB, name })
	const second = await createBrowserPersistence({ indexedDB, name })
	try {
		await checkPersistence(first)
		await first.write('s', 'k', 'saved')
		const a = ownedMarkers(first, 's'),
			b = ownedMarkers(second, 's')
		await Promise.all([a.pending(), b.pending()])
		await a.mark('k')
		await b.mark('k')
		await a.unmark('k')
		expect(await first.pending('s')).toContain('k')
		await first.close()
		expect(await second.read('s', 'k')).toBe('saved')
		expect(await second.read('s', 'k', { now: 1, ttlMs: 100 })).toBeUndefined()
		await b.unmark('k')
	} finally {
		await first.close()
		await second.close()
	}
})
test('browser-deleted and blocked stores reject without a replacement cache', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const first = await createBrowserPersistence({ indexedDB, name })
	indexedDB.deleteDatabase(name)
	await new Promise((r) => setTimeout(r, 10))
	await expect(first.read('s', 'k')).rejects.toMatchObject({ reason: 'versionchange' })
	await first.close()
	const blocking = indexedDB.open(name, 1)
	const database = await new Promise<IDBDatabase>((resolve) => {
		blocking.onsuccess = () => resolve(blocking.result)
	})
	database.onversionchange = () => {}
	const higher = indexedDB.open(name, 2)
	await new Promise<void>((resolve) => {
		higher.onblocked = () => resolve()
	})
	await expect(
		createBrowserPersistence({ indexedDB, name, openTimeoutMs: 10 }),
	).rejects.toMatchObject({ reason: 'blocked' })
	database.close()
	const upgraded = await new Promise<IDBDatabase>((resolve) => {
		higher.onsuccess = () => resolve(higher.result)
	})
	upgraded.close()
})

test('a browser without cross-tab messaging rejects instead of silently dropping invalidations', async () => {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')!
	Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined })
	try {
		await expect(
			createBrowserPersistence({ indexedDB: new IDBFactory(), name: crypto.randomUUID() }),
		).rejects.toMatchObject({ reason: 'unsupported' })
	} finally {
		Object.defineProperty(globalThis, 'BroadcastChannel', descriptor)
	}
})
