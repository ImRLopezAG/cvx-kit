// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb'
import { ConvexError } from 'convex/values'
import { expect, test, vi } from 'vite-plus/test'
import { checkPersistence } from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'
import { ownedMarkers } from '../src/sync/ownership'

test('IndexedDB conforms, survives restart and fences cross-connection acknowledgements', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const first = await indexedDbAdapter({ indexedDB, name })
	const second = await indexedDbAdapter({ indexedDB, name })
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
test('browser-deleted stores reopen and blocked stores reject', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const first = await indexedDbAdapter({ indexedDB, name })
	indexedDB.deleteDatabase(name)
	await new Promise((r) => setTimeout(r, 10))
	expect(await first.read('s', 'k')).toBeUndefined()
	await first.write('s', 'reopened', 'yes')
	expect(await first.read('s', 'reopened')).toBe('yes')
	await first.close()
	await new Promise<void>((resolve) => {
		indexedDB.deleteDatabase(name).onsuccess = () => resolve()
	})
	const blocking = indexedDB.open(name, 1)
	const database = await new Promise<IDBDatabase>((resolve) => {
		blocking.onsuccess = () => resolve(blocking.result)
	})
	database.onversionchange = () => {}
	const higher = indexedDB.open(name, 2)
	await new Promise<void>((resolve) => {
		higher.onblocked = () => resolve()
	})
	await expect(indexedDbAdapter({ indexedDB, name, openTimeoutMs: 10 })).rejects.toMatchObject({
		reason: 'blocked',
	})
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
			indexedDbAdapter({ indexedDB: new IDBFactory(), name: crypto.randomUUID() }),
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
	const driver = await indexedDbAdapter({ indexedDB, name, operationTimeoutMs: 20 })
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
	const { kitCollection } = await import('../src/sync')
	const { makeFunctionReference } = await import('convex/server')
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const indexedDB = new IDBFactory(),
			name = crypto.randomUUID()
		const driver = await indexedDbAdapter({ indexedDB, name, operationTimeoutMs: 20 })
		let answer!: (value: { _id: string }[]) => void, fail!: (error: Error) => void
		const rows = kitCollection({
			id: 'tasks',
			query: makeFunctionReference<'query', {}, { _id: string }[]>('tasks:list'),
			scope: 's',
			adapter: driver,
			client: {
				onUpdate(_r, _a, receive, error) {
					answer = receive
					fail = error!
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
			},
		})
		void rows.preload().catch(() => {})
		answer([{ _id: 'saved' }])
		await rows.utils.awaitSync()
		const request = indexedDB.open(name)
		const other = await new Promise<IDBDatabase>((resolve) => {
			request.onsuccess = () => resolve(request.result)
		})
		const blocker = other.transaction('scopes', 'readwrite')
		let hold = true
		let firstCloseError: unknown
		const keep = () => {
			const read = blocker.objectStore('scopes').get('s')
			read.onsuccess = () => {
				if (hold) keep()
			}
		}
		keep()
		try {
			fail(new ConvexError({ code: 'DENIED', message: 'Access refused' }))
			const closing = rows.utils.close().catch((error) => {
				firstCloseError = error
				throw error
			})
			const closed = expect(closing).rejects.toMatchObject({
				code: 'STORAGE_UNAVAILABLE',
				reason: 'timeout',
			})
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
			await rows.utils.retryPersistence()
			expect(rows.utils.getState().persistenceError).toBeUndefined()
			expect(await driver.entries('s')).toEqual([])
			expect(await driver.pending('s')).toContain('refusal:' + JSON.stringify(['s', 'tasks:list', {}]))
			// Persistence recovers independently; close retains its original outcome.
			await expect(rows.utils.close()).rejects.toBe(firstCloseError)
			await driver.close()
		}
	} finally {
		vi.useRealTimers()
	}
})
