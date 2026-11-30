import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IDBFactory } from 'fake-indexeddb'
import { memoryAdapter, type SyncPersistence } from '../../src/sync'
import { nodeAdapter } from '../../src/sync/node'
import { indexedDbAdapter } from '../../src/sync/browser'
import { expoAdapter } from '../../src/sync/expo'
import { testLocks } from './locks'
import { sqliteShim } from './sqlite-shim'
export const storageKinds = ['memory', 'node', 'indexeddb', 'expo'] as const
export async function testStorage(kind: (typeof storageKinds)[number]) {
	const dir = await mkdtemp(join(tmpdir(), 'sync-outbox-'))
	const locks = testLocks()
	const idb = new IDBFactory(),
		name = crypto.randomUUID()
	const handle = kind === 'expo' ? sqliteShim(join(dir, 'expo.db')) : undefined
	let close = async () => {}
	async function open(): Promise<SyncPersistence> {
		if (kind === 'memory') return memoryAdapter()
		if (kind === 'expo') return expoAdapter(handle!)
		const store =
			kind === 'node'
				? nodeAdapter(join(dir, 'queue.db'))
				: await indexedDbAdapter({ indexedDB: idb, name, locks })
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
