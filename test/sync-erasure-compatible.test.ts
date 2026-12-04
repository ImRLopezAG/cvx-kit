// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { protocolFixture } from './fixture-sync/protocol-fixture'
import { createKit, type KitClient } from '../src/sync'
import { openedScopeRegistry } from '../src/sync/opened-scopes'
import { indexedDbAdapter } from '../src/sync/browser'
import { nodeAdapter } from '../src/sync/node'
import { expoAdapter } from '../src/sync/expo'

for (const kind of ['browser', 'node', 'expo'] as const)
	for (const method of ['kit', 'promised'] as const)
		test(`${kind}: ${method} cleanup requests a fresh lifecycle when storage becomes compatible`, async () => {
			const f = await protocolFixture(kind),
				a = f.adapter
			const device = openedScopeRegistry({ adapter: a, deployment: 'test' })
			let kit: ReturnType<typeof createKit> | undefined
			try {
				for (const scope of ['A', 'B']) {
					await device.register(scope)
					await a.write(scope, 'private', scope)
					await a.outbox!(scope, (s) =>
						s.entries.push({ id: scope, name: 'x:w', args: '{}', fingerprint: 'f', createdAt: 1 }),
					)
				}
				const eraseIncompatibleStorage = async () => {
					await f.marker(1)
					return a.eraseIncompatibleStorage!()
				}
				let work: Promise<unknown>
				if (method === 'kit') {
					kit = createKit({
						scope: 'A',
						adapter: { ...a, eraseIncompatibleStorage },
						// SAFETY: this idle fixture exercises cleanup only, never a native query/mutation.
						client: {
							onUpdate() {
								const stop = () => {}
								return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [] })
							},
							mutation: async () => null,
						} as KitClient,
					})
					await f.marker(999)
					work = kit.purge()
				} else {
					await f.marker(999)
					const input =
						kind === 'browser'
							? indexedDbAdapter({ indexedDB: f.indexedDB, name: f.name })
							: kind === 'expo'
								? expoAdapter(f.handle!)
								: Promise.resolve().then(() => nodeAdapter(f.path))
					await expect(input).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
					const promised = openedScopeRegistry({
						adapter: Object.assign(input, { eraseIncompatibleStorage }),
						deployment: 'test',
					})
					work = promised.purgeOtherScopes({ keep: 'B' }).finally(() => promised.close())
				}
				await expect(work).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
					reason: 'versionchange',
					storageCompatible: true,
					storageErased: false,
				})
				await kit?.close().catch(() => {})
				const fresh =
					kind === 'browser'
						? await indexedDbAdapter({ indexedDB: f.indexedDB, name: f.name })
						: kind === 'expo'
							? await expoAdapter(f.handle!)
							: nodeAdapter(f.path)
				const cleanup = openedScopeRegistry({ adapter: fresh, deployment: 'test' })
				try {
					expect(await fresh.read('B', 'private')).toBe('B')
					expect(await fresh.outbox!('B', (s) => s.entries)).toHaveLength(1)
					await cleanup.purgeOtherScopes({ keep: 'B' })
					expect(await fresh.read('A', 'private')).toBeUndefined()
					expect(await fresh.outbox!('A', (s) => s.entries)).toHaveLength(0)
					expect(await fresh.read('B', 'private')).toBe('B')
					expect(await fresh.outbox!('B', (s) => s.entries)).toHaveLength(1)
				} finally {
					cleanup.close()
					if ('close' in fresh && fresh.close instanceof Function) await fresh.close()
				}
			} finally {
				await kit?.close().catch(() => {})
				device.close()
				await f.close()
			}
		})
