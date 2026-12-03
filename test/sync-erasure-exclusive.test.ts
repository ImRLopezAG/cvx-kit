// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { IDBFactory } from 'fake-indexeddb'
import { indexedDbAdapter, eraseIndexedDbStorage } from '../src/sync/browser'

async function open(indexedDB: IDBFactory, name: string) {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const r = indexedDB.open(name)
		r.onsuccess = () => resolve(r.result)
		r.onerror = () => reject(r.error)
	})
}
async function marker(db: IDBDatabase, version: number, value = 'healthy') {
	await new Promise<void>((resolve, reject) => {
		const tx = db.transaction('scopes', 'readwrite')
		tx.objectStore('scopes').put(version, ['storage-protocol'])
		tx.objectStore('scopes').put(value, ['probe'])
		tx.oncomplete = () => resolve()
		tx.onabort = () => reject(tx.error)
	})
}
async function read(db: IDBDatabase) {
	return new Promise<unknown>((resolve, reject) => {
		const r = db.transaction('scopes').objectStore('scopes').get(['probe'])
		r.onsuccess = () => resolve(r.result)
		r.onerror = () => reject(r.error)
	})
}

test('exclusive erasure checks a compatible peer commit inside the upgrade', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const a = await indexedDbAdapter({ indexedDB, name })
	const peer = await open(indexedDB, name)
	await marker(peer, 999)
	peer.onversionchange = () => peer.close()
	const original = indexedDB.open.bind(indexedDB)
	let intervened = false
	indexedDB.open = (name, version) => {
		if (version && version > peer.version && !intervened) {
			intervened = true
			void marker(peer, 1, 'new-compatible-data')
		}
		return original(name, version)
	}
	try {
		expect(await eraseIndexedDbStorage({ indexedDB, name })).toBeUndefined()
		expect(intervened).toBe(true)
		const fresh = await open(indexedDB, name)
		try {
			expect(await read(fresh)).toBe('new-compatible-data')
		} finally {
			fresh.close()
		}
	} finally {
		peer.close()
		await a.close()
	}
})

test('blocked erasure reports pending and late execution preserves newly compatible data', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const a = await indexedDbAdapter({ indexedDB, name })
	const peer = await open(indexedDB, name)
	await marker(peer, 999)
	let pending: { code?: string; completion?: Promise<unknown> } | undefined
	try {
		try {
			await eraseIndexedDbStorage({ indexedDB, name, operationTimeoutMs: 20 })
		} catch (error) {
			// SAFETY: the assertion below checks the public pending-erasure error contract.
			pending = error as typeof pending
		}
		expect(pending).toMatchObject({ code: 'STORAGE_ERASURE_PENDING' })
		await marker(peer, 1, 'compatible-after-block')
		peer.close()
		await expect(pending!.completion).resolves.toBeUndefined()
		const fresh = await open(indexedDB, name)
		try {
			expect(await read(fresh)).toBe('compatible-after-block')
		} finally {
			fresh.close()
		}
	} finally {
		peer.close()
		await a.close()
	}
})

test('unknown protocol erasure leaves an empty fenced database and fresh open recreates it', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const a = await indexedDbAdapter({ indexedDB, name })
	const peer = await open(indexedDB, name)
	await marker(peer, 999, 'private')
	peer.onversionchange = () => peer.close()
	try {
		await expect(eraseIndexedDbStorage({ indexedDB, name })).resolves.toMatchObject({
			code: 'STORAGE_ERASED',
		})
		const empty = await open(indexedDB, name)
		expect(empty.version).toBeGreaterThan(3)
		expect([...empty.objectStoreNames]).toEqual([])
		empty.close()
		const fresh = await indexedDbAdapter({ indexedDB, name })
		try {
			expect(await fresh.read('B', 'private')).toBeUndefined()
			await fresh.write('B', 'fresh', 'yes')
			expect(await fresh.read('B', 'fresh')).toBe('yes')
		} finally {
			await fresh.close()
		}
	} finally {
		peer.close()
		await a.close()
	}
})

for (const protocol of [1, 999])
	test(`a competing upgrade cannot make an unexecuted erasure report success (${protocol})`, async () => {
		const indexedDB = new IDBFactory(),
			name = crypto.randomUUID()
		const a = await indexedDbAdapter({ indexedDB, name })
		const peer = await open(indexedDB, name)
		await marker(peer, 999)
		peer.onversionchange = () => peer.close()
		const original = indexedDB.open.bind(indexedDB)
		let competed = false
		indexedDB.open = (name, version) => {
			if (version === 4 && !competed) {
				competed = true
				const rival = original(name, 4)
				rival.onupgradeneeded = () => {
					rival.transaction!.objectStore('scopes').put(protocol, ['storage-protocol'])
					rival.transaction!.objectStore('scopes').put('rival-data', ['probe'])
				}
				rival.onsuccess = () => rival.result.close()
			}
			return original(name, version)
		}
		try {
			const receipt = await eraseIndexedDbStorage({ indexedDB, name })
			if (protocol === 1) expect(receipt).toBeUndefined()
			else expect(receipt).toMatchObject({ code: 'STORAGE_ERASED' })
			const fresh = await open(indexedDB, name)
			try {
				if (protocol === 1) {
					expect(await read(fresh)).toBe('rival-data')
					expect(fresh.version).toBe(4)
				} else {
					expect([...fresh.objectStoreNames]).toEqual([])
					expect(fresh.version).toBe(5)
				}
			} finally {
				fresh.close()
			}
		} finally {
			peer.close()
			await a.close()
		}
	})
