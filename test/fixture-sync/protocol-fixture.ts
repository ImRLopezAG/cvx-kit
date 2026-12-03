// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { indexedDbAdapter } from '../../src/sync/browser'
import { nodeAdapter } from '../../src/sync/node'
import { expoAdapter } from '../../src/sync/expo'
import { sqliteShim } from './sqlite-shim'
import type { SyncPersistence } from '../../src/sync/persistence'

export async function protocolFixture(kind: 'browser' | 'node' | 'expo') {
	const dir = await mkdtemp(join(tmpdir(), 'sync-protocol-paths-'))
	const path = join(dir, 'store.db'),
		indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const handle = kind === 'expo' ? sqliteShim(path) : undefined
	const adapter =
		kind === 'browser'
			? await indexedDbAdapter({ indexedDB, name })
			: kind === 'node'
				? nodeAdapter(path)
				: await expoAdapter(handle!)
	const sql = kind === 'browser' ? undefined : new DatabaseSync(path)
	const hasIncarnation = sql
		?.prepare('PRAGMA table_info(cvx_sync_protocol)')
		.all()
		.some((c) => c.name === 'incarnation')
	const incarnation = hasIncarnation
		? sql?.prepare('SELECT incarnation FROM cvx_sync_protocol WHERE id=1').get()?.incarnation
		: undefined
	const raw =
		kind === 'browser'
			? await new Promise<IDBDatabase>((resolve, reject) => {
					const r = indexedDB.open(name)
					r.onsuccess = () => resolve(r.result)
					r.onerror = () => reject(r.error)
				})
			: undefined
	if (raw) raw.onversionchange = () => raw.close()
	async function marker(value: number | string | undefined) {
		if (sql) {
			if (value === undefined) sql.exec('DELETE FROM cvx_sync_protocol')
			else if (hasIncarnation)
				sql
					.prepare('INSERT OR REPLACE INTO cvx_sync_protocol(id,version,incarnation) VALUES(1,?,?)')
					.run(value, incarnation!)
			else
				sql.prepare('INSERT OR REPLACE INTO cvx_sync_protocol(id,version) VALUES(1,?)').run(value)
		} else
			await new Promise<void>((resolve, reject) => {
				const tx = raw!.transaction('scopes', 'readwrite'),
					store = tx.objectStore('scopes')
				if (value === undefined) store.delete(['storage-protocol'])
				else store.put(value, ['storage-protocol'])
				tx.oncomplete = () => resolve()
				tx.onabort = () => reject(tx.error)
			})
	}
	return {
		adapter,
		path,
		handle,
		marker,
		sql,
		raw,
		indexedDB,
		name,
		async erased() {
			if (sql)
				return (
					sql
						.prepare(
							"SELECT name FROM sqlite_master WHERE name='cvx_sync' OR name GLOB 'cvx_sync_*'",
						)
						.all().length === 0
				)
			const db = await new Promise<IDBDatabase>((resolve, reject) => {
				const r = indexedDB.open(name)
				r.onsuccess = () => resolve(r.result)
				r.onerror = () => reject(r.error)
			})
			try {
				return db.objectStoreNames.length === 0
			} finally {
				db.close()
			}
		},
		async close() {
			raw?.close()
			sql?.close()
			// SAFETY: only the Node/browser drivers add close; the shared persistence contract omits it.
			await (adapter as SyncPersistence & { close?: () => Promise<void> }).close?.()
			await handle?.closeAsync()
			await rm(dir, { recursive: true, force: true })
		},
	}
}
