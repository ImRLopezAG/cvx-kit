// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { protocolFixture } from './fixture-sync/protocol-fixture'
import { nodeAdapter } from '../src/sync/node'
import { expoAdapter } from '../src/sync/expo'
import { indexedDbAdapter } from '../src/sync/browser'
import { openedScopeRegistry } from '../src/sync/opened-scopes'
import { createKit, type KitClient } from '../src/sync'
for (const kind of ['node', 'expo'] as const)
	test(`${kind}: old SQL handles stay fenced after erasure and fresh open`, async () => {
		const f = await protocolFixture(kind)
		const bound = f.adapter.withScopeEpoch!('A', 0)
		const peer = kind === 'node' ? nodeAdapter(f.path) : await expoAdapter(f.handle!)
		let fresh: typeof f.adapter | undefined
		try {
			await f.marker(999)
			await f.adapter.eraseIncompatibleStorage!()
			fresh = kind === 'node' ? nodeAdapter(f.path) : await expoAdapter(f.handle!)
			await fresh.write('A', 'new', 'current')
			for (const old of [f.adapter, bound, peer]) {
				await expect(old.read('A', 'new')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
				await expect(old.write('A', 'late', 'secret')).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				})
				await expect(
					old.outbox!('A', () => {
						throw Error('must not enter')
					}),
				).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
			}
			expect(await fresh.read('A', 'late')).toBeUndefined()
		} finally {
			// SAFETY: only Node owns a close method; Expo uses the fixture-owned handle.
			for (const a of [peer, fresh]) {
				if (a && 'close' in a && a.close instanceof Function) await a.close()
			}
			await f.close()
		}
	})
for (const kind of ['browser', 'node', 'expo'] as const)
	for (const protocol of [999, undefined, 'future'] as const)
		test(`${kind}: initial incompatible open still allows privacy cleanup (${protocol})`, async () => {
			const f = await protocolFixture(kind)
			try {
				await f.adapter.write('A', 'private', 'previous-user')
				await f.marker(protocol)
				if (kind === 'node') {
					expect(() => nodeAdapter(f.path)).toThrow(/protocol/)
					const { eraseNodeStorage } = await import('../src/sync/node')
					await expect(eraseNodeStorage(f.path)).resolves.toMatchObject({ code: 'STORAGE_ERASED' })
				} else {
					const input =
						kind === 'browser'
							? indexedDbAdapter({ name: f.name, indexedDB: f.indexedDB })
							: expoAdapter(f.handle!)
					await expect(input).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
					// Exercise the promised registry adapter passed through kit.purge, not just the helper.
					const registry = openedScopeRegistry({ adapter: input, deployment: 'test' })
					const kit = createKit({
						adapter: registry.adapter,
						scope: 'A',
						// SAFETY: this idle fixture only starts a purge and never invokes a query or mutation.
						client: {
							onUpdate() {
								const stop = () => {}
								return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [] })
							},
							mutation: async () => null,
						} as KitClient,
					})
					try {
						await expect(kit.purge()).resolves.toMatchObject({
							code: 'STORAGE_ERASED',
							storageErased: true,
						})
					} finally {
						await kit.close().catch(() => {})
						registry.close()
					}
				}
				if (f.sql)
					expect(
						f.sql
							.prepare(
								"SELECT name FROM sqlite_master WHERE name='cvx_sync' OR name GLOB 'cvx_sync_*'",
							)
							.all(),
					).toEqual([])
				else expect(await f.indexedDB.databases()).toEqual([])
			} finally {
				await f.close()
			}
		})

for (const kind of ['node', 'expo'] as const)
	for (const schema of [
		'CREATE TABLE cvx_sync_protocol (id INTEGER PRIMARY KEY, protocol_version INTEGER)',
		'CREATE TABLE cvx_sync_protocol (protocol_version INTEGER)',
		'CREATE VIEW cvx_sync_protocol AS SELECT 999 AS version, 1 AS id',
	])
		test(`${kind}: incompatible marker shape erases without reading old columns (${schema})`, async () => {
			const f = await protocolFixture(kind)
			try {
				await f.adapter.write('A', 'private', 'secret')
				f.sql!.exec(
					"CREATE TABLE host_data (kept TEXT); INSERT INTO host_data VALUES('kept'); DROP TABLE cvx_sync_protocol;" +
						schema,
				)
				await expect(f.adapter.read('A', 'private')).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				})
				if (kind === 'node') {
					expect(() => nodeAdapter(f.path)).toThrow(/protocol/)
					const { eraseNodeStorage } = await import('../src/sync/node')
					await expect(eraseNodeStorage(f.path)).resolves.toMatchObject({ code: 'STORAGE_ERASED' })
				} else {
					const input = expoAdapter(f.handle!)
					await expect(input).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
					const registry = openedScopeRegistry({ adapter: input, deployment: 'test' })
					try {
						await expect(registry.purgeOtherScopes({ keep: 'B' })).resolves.toMatchObject({
							code: 'STORAGE_ERASED',
						})
					} finally {
						registry.close()
					}
				}
				expect(
					f
						.sql!.prepare(
							"SELECT name FROM sqlite_master WHERE name='cvx_sync' OR name GLOB 'cvx_sync_*'",
						)
						.all(),
				).toEqual([])
				expect(f.sql!.prepare('SELECT kept FROM host_data').get()?.kept).toBe('kept')
			} finally {
				await f.close()
			}
		})
