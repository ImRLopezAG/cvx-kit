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
import { deliveryQueue } from '../src/sync/delivery'

test('IndexedDB refuses a future protocol on open and before reading the outbox', async () => {
	const indexedDB = new IDBFactory(),
		name = crypto.randomUUID()
	const adapter = await indexedDbAdapter({ indexedDB, name })
	const queued = {
		id: 'kept',
		name: 'x:write',
		args: '{}',
		fingerprint: 'rows\nwrite',
		createdAt: 1,
	}
	await adapter.outbox!('A', (state) => {
		state.entries.push(queued)
	})
	const raw = await new Promise<IDBDatabase>((resolve, reject) => {
		const r = indexedDB.open(name)
		r.onsuccess = () => resolve(r.result)
		r.onerror = () => reject(r.error)
	})
	try {
		await new Promise<void>((resolve, reject) => {
			const tx = raw.transaction('scopes', 'readwrite')
			tx.objectStore('scopes').put(999, ['storage-protocol'])
			tx.oncomplete = () => resolve()
			tx.onabort = () => reject(tx.error)
		})
		let read = false
		await expect(
			adapter.outbox!('A', () => {
				read = true
			}),
		).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', reason: 'unsupported' })
		expect(read).toBe(false)
		await expect(adapter.scopeRegistry!.transition('A', 'retire')).rejects.toMatchObject({
			code: 'STORAGE_UNAVAILABLE',
		})
		await expect(indexedDbAdapter({ indexedDB, name })).rejects.toMatchObject({
			code: 'STORAGE_UNAVAILABLE',
			reason: 'unsupported',
		})
		await new Promise<void>((resolve, reject) => {
			const tx = raw.transaction('scopes', 'readwrite')
			tx.objectStore('scopes').put(1, ['storage-protocol'])
			tx.oncomplete = () => resolve()
			tx.onabort = () => reject(tx.error)
		})
		expect(await adapter.outbox!('A', (state) => state.entries)).toEqual([queued])
		expect(await adapter.scopeRegistry!.epoch('A')).toBe(0)
	} finally {
		raw.close()
		await adapter.close()
	}
})
for (const kind of ['node', 'expo'] as const)
	test(`${kind}: future protocol prevents open and active delivery without touching records`, async () => {
		const dir = await mkdtemp(join(tmpdir(), 'sync-protocol-')),
			path = join(dir, 'store.db')
		const handle = kind === 'expo' ? sqliteShim(path) : undefined
		const adapter = kind === 'node' ? nodeAdapter(path) : await expoAdapter(handle!)
		const raw = new DatabaseSync(path)
		// Independent process/connection simulates a future SDK upgrading this store.
		raw.exec(
			'CREATE TABLE IF NOT EXISTS cvx_sync_protocol (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)',
		)
		const q = deliveryQueue({
			storage: adapter,
			scope: 'A',
			online: () => true,
			ledger: async (f) => f(),
			execute: async () => {
				throw Error('must not send')
			},
		})
		q.register('rows\nwrite', {
			targets: new Set(['rows']),
			activate: (_a, _i, answer) => answer(),
			landed: async () => undefined,
			confirmed() {},
		})
		try {
			const queued = {
				id: 'kept',
				name: 'x:other',
				args: '{}',
				fingerprint: 'unregistered',
				createdAt: 1,
			}
			await adapter.outbox!('A', (state) => {
				state.entries.push(queued)
			})
			await q.prepare()
			raw.exec('INSERT OR REPLACE INTO cvx_sync_protocol(id,version) VALUES(1,999)')
			const reply = q.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await expect(reply.stored).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
			expect(q.state().storageUnavailable).toBe(true)
			let read = false
			await expect(
				adapter.outbox!('A', () => {
					read = true
				}),
			).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', reason: 'unsupported' })
			expect(read).toBe(false)
			await expect(adapter.scopeRegistry!.transition('A', 'retire')).rejects.toMatchObject({
				code: 'STORAGE_UNAVAILABLE',
			})
			if (kind === 'node') expect(() => nodeAdapter(path)).toThrow(/protocol/i)
			else await expect(expoAdapter(handle!)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
			raw.exec('UPDATE cvx_sync_protocol SET version=1 WHERE id=1')
			expect(await adapter.outbox!('A', (state) => state.entries)).toEqual([queued])
			expect(await adapter.scopeRegistry!.epoch('A')).toBe(0)
		} finally {
			q.closeStoredCallers()
			await q.close()
			raw.close()
			// SAFETY: only the Node test adapter adds an optional close method to persistence.
			await (adapter as { close?: () => Promise<void> }).close?.()
			await handle?.closeAsync()
			await rm(dir, { recursive: true, force: true })
		}
	})
