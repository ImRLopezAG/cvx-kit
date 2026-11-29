import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IDBFactory } from 'fake-indexeddb'
import { createMemoryPersistence, type SyncPersistence } from '../../src/sync'
import { createNodeSQLitePersistence } from '../../src/sync/node'
import { createBrowserPersistence } from '../../src/sync/browser'
import { createSQLitePersistence } from '../../src/sync/sqlite'
import { sqliteShim } from './sqlite-shim'
export const storageKinds = ['memory', 'node', 'indexeddb', 'expo'] as const
export async function testStorage(kind: (typeof storageKinds)[number]) {
	const dir = await mkdtemp(join(tmpdir(), 'sync-outbox-'))
	const idb = new IDBFactory(),
		name = crypto.randomUUID()
	const handle = kind === 'expo' ? sqliteShim(join(dir, 'expo.db')) : undefined
	let close = async () => {}
	async function open(): Promise<SyncPersistence> {
		if (kind === 'memory') return createMemoryPersistence()
		if (kind === 'expo') return createSQLitePersistence(handle!)
		const store =
			kind === 'node'
				? createNodeSQLitePersistence(join(dir, 'queue.db'))
				: await createBrowserPersistence({ indexedDB: idb, name })
		close = () => store.close()
		return store
	}
	let store = await open()
	return {
		get store() {
			return store
		},
		async reopen() {
			if (kind === 'memory' || kind === 'expo') return
			await close()
			store = await open()
		},
		async cleanup() {
			await close()
			await handle?.closeAsync()
			await rm(dir, { recursive: true, force: true })
		},
	}
}
