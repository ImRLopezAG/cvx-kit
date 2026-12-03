// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { IDBFactory } from 'fake-indexeddb'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { indexedDbAdapter } from '../src/sync/browser'
import { nodeAdapter } from '../src/sync/node'
import { expoAdapter } from '../src/sync/expo'
import { sqliteShim } from './fixture-sync/sqlite-shim'
import type { SyncPersistence } from '../src/sync/persistence'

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
	const raw =
		kind === 'browser'
			? await new Promise<IDBDatabase>((resolve, reject) => {
					const r = indexedDB.open(name)
					r.onsuccess = () => resolve(r.result)
					r.onerror = () => reject(r.error)
				})
			: undefined
	async function marker(value: number | string | undefined) {
		if (sql) {
			if (value === undefined) sql.exec('DELETE FROM cvx_sync_protocol')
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
		marker,
		sql,
		raw,
		indexedDB,
		name,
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
for (const kind of ['browser', 'node', 'expo'] as const)
	for (const protocol of [999, undefined, 'future'] as const)
		test(`${kind}: every ordinary path refuses protocol ${String(protocol)} on an open adapter`, async () => {
			const f = await protocolFixture(kind),
				a = f.adapter,
				registry = a.scopeRegistry!
			try {
				await a.write('A', 'private', 'secret')
				await a.mark('A', 'kept')
				await registry.register('dep', 'A')
				const bound = a.withScopeEpoch!('A', 0)
				await f.marker(protocol)
				const paths = {
					epoch: () => registry.epoch('A'),
					advance: () => registry.advanceEpoch('A'),
					register: () => registry.register('dep', 'B'),
					list: () => registry.list('dep'),
					activate: () => registry.transition('A', 'activate'),
				}
				for (const [label, d] of [
					['raw', a],
					['bound', bound],
				] as const)
					Object.assign(paths, {
						[label + ' read']: () => d.read('A', 'private'),
						[label + ' read policy']: () => d.read('A', 'private', { now: 1, ttlMs: 1000 }),
						[label + ' write']: () => d.write('A', 'new', 'leak'),
						[label + ' remove']: () => d.remove('A', 'private'),
						[label + ' entries']: () => d.entries('A'),
						[label + ' mark']: () => d.mark('A', 'new'),
						[label + ' pending']: () => d.pending('A'),
						[label + ' markers']: () => d.markerVersions('A'),
						[label + ' unmark']: () => d.unmark('A', 'kept'),
						[label + ' conditional unmark']: () => d.unmark('A', 'kept', null),
						[label + ' outbox']: () =>
							d.outbox!('A', () => {
								throw Error('callback must never run')
							}),
					})
				for (const [path, run] of Object.entries(paths))
					await expect
						.soft(run(), path)
						.rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', reason: 'unsupported' })
				await f.marker(1)
				expect(await a.read('A', 'private')).toBe('secret')
				expect(await a.read('A', 'new')).toBeUndefined()
				expect(await a.pending('A')).toEqual(['kept'])
				expect(await registry.list('dep')).toEqual(['A'])
				expect(await registry.epoch('A')).toBe(0)
			} finally {
				await f.close()
			}
		})
