// @vitest-environment node
import { forceCloseDatabase, IDBFactory, IDBTransaction } from 'fake-indexeddb'
import { expect, test, vi } from 'vite-plus/test'
import { indexedDbAdapter } from '../src/sync/browser'

function completed<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})
}

test('IndexedDB construction does not read browser globals or open until consumed', async () => {
	const indexedDB = new IDBFactory()
	const open = vi.spyOn(indexedDB, 'open')
	const readGlobal = vi.fn(() => indexedDB)
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
	Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get: readGlobal })
	const pending = indexedDbAdapter({ name: crypto.randomUUID() })
	try {
		expect(pending).not.toBeInstanceOf(Promise)
		expect(readGlobal).not.toHaveBeenCalled()
		expect(open).not.toHaveBeenCalled()
		const driver = await pending
		expect(await pending).toBe(driver)
		expect(open).toHaveBeenCalledTimes(1)
		expect(readGlobal).toHaveBeenCalledTimes(1)
	} finally {
		await (await pending).close()
		if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor)
		else Reflect.deleteProperty(globalThis, 'indexedDB')
	}
})

test('lazy construction catches and finally observe the same memoized open failure', async () => {
	const indexedDB = new IDBFactory()
	const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
		throw new Error('storage unavailable')
	})
	const pending = indexedDbAdapter({ indexedDB })
	expect(open).not.toHaveBeenCalled()
	expect(await pending.catch((error) => error)).toMatchObject({ reason: 'unavailable' })
	const done = vi.fn()
	await expect(pending.finally(done)).rejects.toMatchObject({ reason: 'unavailable' })
	expect(done).toHaveBeenCalledTimes(1)
	expect(open).toHaveBeenCalledTimes(1)
})

test.each(['snapshot', 'registry', 'outbox'] as const)(
	'deleted IndexedDB reopens for the next %s operation on the same adapter and channel',
	async (operation) => {
		const indexedDB = new IDBFactory(),
			name = crypto.randomUUID()
		const open = vi.spyOn(indexedDB, 'open')
		const driver = await indexedDbAdapter({ indexedDB, name })
		const channel = driver.channel
		const receive = vi.fn()
		const unsubscribe = channel.subscribe(receive)
		try {
			await driver.write('s', 'old', 'deleted')
			await completed(indexedDB.deleteDatabase(name))
			expect(open).toHaveBeenCalledTimes(1)
			const fresh = () =>
				operation === 'snapshot'
					? driver.write('s', 'fresh', 'restored')
					: operation === 'registry'
						? driver.scopeRegistry!.list('deployment')
						: driver.outbox!('s', (state) => state.entries)
			await Promise.all([fresh(), fresh()])
			expect(open).toHaveBeenCalledTimes(2)
			expect(driver.channel).toBe(channel)
			channel.publish({ kind: 'invalidate', scope: 's', identity: null, origin: 'test' })
			expect(receive).toHaveBeenCalledTimes(1)
			expect(await driver.read('s', 'old')).toBeUndefined()
			await driver.write('s', 'fresh', 'restored')
			expect(await driver.read('s', 'fresh')).toBe('restored')
			expect(await driver.scopeRegistry!.transition('s', 'activate')).toMatchObject({ epoch: 0 })
			expect(await driver.outbox!('s', (state) => state.entries)).toEqual([])
			await driver.reopen()
			expect(open).toHaveBeenCalledTimes(2)
		} finally {
			unsubscribe()
			await driver.close()
		}
	},
)

test('unexpected connection closure can reopen without erasing committed data', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const open = vi.spyOn(indexedDB, 'open')
	const driver = await indexedDbAdapter({ indexedDB, name })
	try {
		await driver.write('s', 'k', 'saved')
		forceCloseDatabase(open.mock.results[0].value.result)
		expect(await driver.read('s', 'k')).toBe('saved')
	} finally {
		await driver.close()
	}
	await expect(driver.reopen()).rejects.toMatchObject({ reason: 'closed' })
})

test('a compatible higher-version upgrade reopens without losing data or downgrading', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const driver = await indexedDbAdapter({ indexedDB, name })
	let upgraded: IDBDatabase | undefined
	try {
		await driver.write('s', 'k', 'saved')
		await driver.scopeRegistry!.register('deployment', 's')
		const request = indexedDB.open(name, 4)
		request.onupgradeneeded = () => request.result.createObjectStore('future')
		upgraded = await completed(request)
		expect(await driver.read('s', 'k')).toBe('saved')
		expect(await driver.scopeRegistry!.list('deployment')).toEqual(['s'])
		expect(await driver.outbox!('s', (state) => state.entries)).toEqual([])
		await driver.write('s', 'fresh', 'new')
		expect(await driver.read('s', 'fresh')).toBe('new')
		expect(upgraded.version).toBe(4)
		expect(upgraded.objectStoreNames.contains('future')).toBe(true)
	} finally {
		upgraded?.close()
		await driver.close()
	}
})

test.each([
	'missing store',
	'missing index',
	'wrong key path',
	'wrong uniqueness',
	'multi-entry',
] as const)(
	'an incompatible higher-version schema (%s) rejects without deleting or downgrading it',
	async (change) => {
		const indexedDB = new IDBFactory(),
			name = crypto.randomUUID()
		const driver = await indexedDbAdapter({ indexedDB, name })
		let upgraded: IDBDatabase | undefined
		try {
			await driver.write('s', 'k', 'saved')
			const request = indexedDB.open(name, 4)
			request.onupgradeneeded = () => {
				if (change === 'missing store') {
					request.result.deleteObjectStore('outbox')
					return
				}
				const store = request.transaction!.objectStore('outbox')
				if (change === 'multi-entry') {
					store.deleteIndex('scope')
					store.createIndex('scope', 'scope', { multiEntry: true })
					return
				}
				store.deleteIndex('id')
				if (change === 'wrong key path') store.createIndex('id', 'id', { unique: true })
				if (change === 'wrong uniqueness') store.createIndex('id', ['scope', 'id'])
			}
			upgraded = await completed(request)
			await expect(driver.read('s', 'k')).rejects.toMatchObject({
				reason: 'unsupported',
				message: 'IndexedDB schema is incompatible with sync persistence',
			})
			expect(upgraded.version).toBe(4)
			const stored = await completed(upgraded.transaction('scopes').objectStore('scopes').get('s'))
			expect(stored.rows).toHaveLength(1)
		} finally {
			upgraded?.close()
			await driver.close()
		}
	},
)

test('failed automatic reopen rejects that call and the next fresh write can recover', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const driver = await indexedDbAdapter({ indexedDB, name, openTimeoutMs: 20 })
	await completed(indexedDB.deleteDatabase(name))
	const blocker = await completed(indexedDB.open(name, 1))
	blocker.onversionchange = () => {}
	try {
		await expect(driver.write('s', 'k', 'discarded')).rejects.toMatchObject({ reason: 'blocked' })
	} finally {
		blocker.close()
	}
	try {
		// Drain the failed open request before recreating the original schema.
		await completed(indexedDB.deleteDatabase(name))
		await driver.write('s', 'fresh', 'saved')
		expect(await driver.entries('s')).toHaveLength(1)
	} finally {
		await driver.close()
	}
})

test('reopening keeps the open deadline and closes a connection delivered after timeout', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const driver = await indexedDbAdapter({ indexedDB, name, openTimeoutMs: 1000 })
	await completed(indexedDB.deleteDatabase(name))
	const request = indexedDB.open(name, 2)
	request.onupgradeneeded = () => request.result.createObjectStore('scopes')
	const late = await completed(request)
	expect(() => late.transaction('scopes')).not.toThrow()
	// A host that never reports completion must still reject; then deliver its late success.
	// SAFETY: the adapter only assigns open handlers and reads result in this stalled-host fixture.
	const stalled = { result: late } as IDBOpenDBRequest
	const open = vi.spyOn(indexedDB, 'open').mockReturnValueOnce(stalled)
	try {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		let finished = false
		const operation = driver.write('s', 'k', 'never replayed').catch((error) => {
			finished = true
			return error
		})
		await vi.advanceTimersByTimeAsync(999)
		expect(finished).toBe(false)
		await vi.advanceTimersByTimeAsync(2)
		expect(await operation).toMatchObject({ reason: 'blocked' })
		vi.useRealTimers()
		stalled.onsuccess!.call(stalled, new Event('success'))
		expect(() => late.transaction('scopes')).toThrow()
		await completed(indexedDB.deleteDatabase(name))
		await driver.write('s', 'fresh', 'saved')
		expect(await driver.read('s', 'fresh')).toBe('saved')
	} finally {
		vi.useRealTimers()
		open.mockRestore()
		late.close()
		await driver.close()
	}
})

test('current-version fallback shares the original connection deadline', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const driver = await indexedDbAdapter({ indexedDB, name, openTimeoutMs: 1000 })
	await completed(indexedDB.deleteDatabase(name))
	// SAFETY: this host fixture supplies the error read by the adapter and accepts event handlers.
	const lower = {
		error: new DOMException('newer version exists', 'VersionError'),
	} as IDBOpenDBRequest
	// SAFETY: this never-settling host fixture only receives assigned event handlers.
	const current = {} as IDBOpenDBRequest
	const open = vi.spyOn(indexedDB, 'open').mockReturnValueOnce(lower).mockReturnValueOnce(current)
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	let result: unknown
	const operation = driver.read('s', 'k').then(
		(value) => {
			result = value
		},
		(error) => {
			result = error
		},
	)
	try {
		await vi.advanceTimersByTimeAsync(998)
		lower.onerror!.call(lower, new Event('error'))
		await vi.advanceTimersByTimeAsync(3)
		expect(result).toMatchObject({ reason: 'blocked' })
		expect(open).toHaveBeenCalledTimes(2)
		expect(open.mock.calls[1]).toEqual([name])
	} finally {
		await vi.advanceTimersByTimeAsync(20)
		await operation
		vi.useRealTimers()
		open.mockRestore()
		await driver.close()
	}
})

test('owner close during reopening prevents a late connection from reviving the adapter', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const driver = await indexedDbAdapter({ indexedDB, name })
	await completed(indexedDB.deleteDatabase(name))
	const reopening = expect(driver.write('s', 'k', 'cancelled')).rejects.toMatchObject({
		reason: 'closed',
	})
	await driver.close()
	await reopening
	await expect(driver.read('s', 'k')).rejects.toMatchObject({ reason: 'closed' })
	await expect(driver.reopen()).rejects.toMatchObject({ reason: 'closed' })
	await completed(indexedDB.deleteDatabase(name))
})

test('uncancellable transaction timeout stays terminal instead of automatically reopening', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const open = vi.spyOn(indexedDB, 'open')
	const driver = await indexedDbAdapter({ indexedDB, name, operationTimeoutMs: 10 })
	const other = await completed(indexedDB.open(name))
	const blocker = other.transaction('scopes', 'readwrite')
	let hold = true
	const keep = () => {
		const read = blocker.objectStore('scopes').get('s')
		read.onsuccess = () => {
			if (hold) keep()
		}
	}
	keep()
	const abort = vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementationOnce(() => {
		throw new Error('outcome uncertain')
	})
	try {
		await expect(driver.write('s', 'k', 'uncertain')).rejects.toMatchObject({ reason: 'timeout' })
		await expect(driver.read('s', 'k')).rejects.toMatchObject({ reason: 'timeout' })
		expect(open).toHaveBeenCalledTimes(2)
	} finally {
		abort.mockRestore()
		hold = false
		await new Promise<void>((resolve) => {
			blocker.oncomplete = () => resolve()
		})
		other.close()
		await driver.close()
	}
})

test('old epoch binding cannot regain authority after database deletion recycles its epoch', async () => {
	const { openedScopeRegistry, bindScopePersistence, ScopeRetiredError } =
		await import('../src/sync/opened-scopes')
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const channel = {
		publish() {},
		subscribe() {
			return () => {}
		},
	}
	const raw = await indexedDbAdapter({ indexedDB, name, channel })
	const one = openedScopeRegistry({ adapter: raw, deployment: 'test', channel })
	await one.activate('A')
	const old = bindScopePersistence(one.adapter, 'A')
	await old.write('A', 'old', 'OLD')
	const cleaner = openedScopeRegistry({ adapter: raw, deployment: 'test', channel })
	await cleaner.purgeOtherScopes({ keep: 'B' })
	await completed(indexedDB.deleteDatabase(name))
	const fresh = await indexedDbAdapter({ indexedDB, name, channel })
	const two = openedScopeRegistry({ adapter: fresh, deployment: 'test', channel })
	try {
		await two.activate('A')
		await two.adapter.write('A', 'fresh', 'NEW')
		await raw.reopen()
		await expect(old.write('A', 'fresh', 'STALE')).rejects.toBeInstanceOf(ScopeRetiredError)
		await expect(
			old.outbox!('A', (s) => {
				s.engine = { clientId: 'stale', next: 99 }
			}),
		).rejects.toBeInstanceOf(ScopeRetiredError)
		expect(await fresh.read('A', 'fresh')).toBe('NEW')
		expect(await fresh.outbox!('A', (s) => s.engine)).toBeUndefined()
	} finally {
		one.close()
		cleaner.close()
		two.close()
		await raw.close()
		await fresh.close()
	}
})
