// @vitest-environment node
import { forceCloseDatabase, IDBFactory } from 'fake-indexeddb'
import { expect, test, vi } from 'vite-plus/test'
import { indexedDbAdapter } from '../src/sync/browser'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { bindScopePersistence, openedScopeRegistry } from '../src/sync/opened-scopes'

const completed = <T>(request: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})

for (const hostChannel of [false, true])
	for (const event of ['delete', 'close', 'upgrade'] as const)
		test(`${event} proactively fences registered storage lifetimes before a write (host channel ${hostChannel})`, async () => {
			const indexedDB = new IDBFactory(),
				name = crypto.randomUUID()
			const open = vi.spyOn(indexedDB, 'open')
			const channel = createMemoryInvalidationChannel()
			const publish = vi.spyOn(channel, 'publish')
			const raw = await indexedDbAdapter({ indexedDB, name, channel })
			const registry = openedScopeRegistry({
				adapter: raw,
				deployment: 'test',
				channel: hostChannel ? createMemoryInvalidationChannel() : raw.channel,
			})
			await registry.activate('A')
			const session = bindScopePersistence(registry.adapter, 'A')
			await session.write('A', 'saved', 'readable')
			const notices: unknown[] = []
			const off = session.channel!.subscribe((message) => notices.push(message))
			let upgraded: IDBDatabase | undefined
			try {
				if (event === 'delete') await completed(indexedDB.deleteDatabase(name))
				else if (event === 'close') forceCloseDatabase(open.mock.results[0].value.result)
				else upgraded = await completed(indexedDB.open(name, 3))
				await expect.poll(() => notices.length).toBe(1)
				expect(notices[0]).toMatchObject({ kind: 'retire', scope: 'A', storageReplaced: true })
				// Connection fencing must not send a synthetic epoch to a recovered peer.
				expect(publish).not.toHaveBeenCalled()
				await expect(session.write('A', 'rejected', 'lost')).rejects.toMatchObject({
					code: 'SCOPE_RETIRED',
					storageReplaced: true,
				})
				await registry.activate('A')
				const fresh = bindScopePersistence(registry.adapter, 'A')
				expect(await fresh.read('A', 'saved')).toBe(event === 'delete' ? undefined : 'readable')
				expect(await fresh.read('A', 'rejected')).toBeUndefined()
				await fresh.write('A', 'explicit', 'accepted')
				expect(await fresh.read('A', 'explicit')).toBe('accepted')
				await expect(session.write('A', 'rejected', 'still fenced')).rejects.toMatchObject({
					code: 'SCOPE_RETIRED',
					storageReplaced: true,
				})
			} finally {
				off()
				registry.close()
				upgraded?.close()
				await raw.close()
			}
		})

test('owner close does not report storage replacement', async () => {
	const raw = await indexedDbAdapter({ indexedDB: new IDBFactory(), name: crypto.randomUUID() })
	const registry = openedScopeRegistry({ adapter: raw, deployment: 'test' })
	await registry.activate('A')
	const receive = vi.fn()
	const off = registry.adapter.channel!.subscribe(receive)
	await raw.close()
	expect(receive).not.toHaveBeenCalled()
	off()
	registry.close()
})
