// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb'
import { expect, test, vi } from 'vite-plus/test'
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

test.each([
	'read',
	'write',
	'remove',
	'purge',
	'entries',
	'mark',
	'pending',
	'markerVersions',
	'unmark',
] as const)('IndexedDB %s rejects its deadline and cannot commit later', async (operation) => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const driver = await createBrowserPersistence({ indexedDB, name, operationTimeoutMs: 20 })
	const request = indexedDB.open(name)
	const other = await new Promise<IDBDatabase>((resolve) => {
		request.onsuccess = () => resolve(request.result)
	})
	const blocker = other.transaction('scopes', 'readwrite')
	let hold = true
	const keep = () => {
		const read = blocker.objectStore('scopes').get('s')
		read.onsuccess = () => {
			if (hold) keep()
		}
	}
	keep()
	try {
		const call = () =>
			operation === 'write'
				? driver.write('s', 'k', 'late')
				: operation === 'purge' ||
					  operation === 'entries' ||
					  operation === 'pending' ||
					  operation === 'markerVersions'
					? driver[operation]('s')
					: driver[operation]('s', 'k')
		const result = await Promise.race([
			call().then(
				() => 'resolved',
				(error) => error,
			),
			new Promise((resolve) => setTimeout(() => resolve('hung'), 100)),
		])
		expect(result).toMatchObject({ reason: 'timeout' })
	} finally {
		hold = false
		await new Promise<void>((resolve) => {
			blocker.oncomplete = () => resolve()
		})
		expect(await driver.entries('s')).toEqual([])
		expect(await driver.pending('s')).toEqual([])
		other.close()
		await driver.close()
	}
})

test('a timed-out refusal marker remains failed in the session ledger until recovery', async () => {
	const { createSync } = await import('../src/sync')
	const { makeFunctionReference } = await import('convex/server')
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const indexedDB = new IDBFactory(),
			name = crypto.randomUUID()
		const driver = await createBrowserPersistence({ indexedDB, name, operationTimeoutMs: 20 })
		let answer!: (value: { _id: string }[]) => void, fail!: (error: Error) => void
		const sync = createSync({
			scope: 's',
			persistence: driver,
			client: {
				onUpdate(_r, _a, receive, error) {
					answer = receive
					fail = error!
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
			},
		})
		const rows = sync.list(makeFunctionReference<'query', {}, { _id: string }[]>('tasks:list'), {})
		void rows.preload().catch(() => {})
		answer([{ _id: 'saved' }])
		await rows.utils.awaitSync()
		const request = indexedDB.open(name)
		const other = await new Promise<IDBDatabase>((resolve) => {
			request.onsuccess = () => resolve(request.result)
		})
		const blocker = other.transaction('scopes', 'readwrite')
		let hold = true
		const keep = () => {
			const read = blocker.objectStore('scopes').get('s')
			read.onsuccess = () => {
				if (hold) keep()
			}
		}
		keep()
		try {
			fail(new Error('Access refused'))
			const closed = expect(sync.close()).rejects.toMatchObject({ reason: 'timeout' })
			await vi.advanceTimersByTimeAsync(21)
			await closed
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().persistenceError).toMatchObject({ reason: 'timeout' })
		} finally {
			hold = false
			await new Promise<void>((resolve) => {
				blocker.oncomplete = () => resolve()
			})
			other.close()
			await sync.retryInvalidations()
			await sync.close()
			await driver.close()
		}
	} finally {
		vi.useRealTimers()
	}
})
