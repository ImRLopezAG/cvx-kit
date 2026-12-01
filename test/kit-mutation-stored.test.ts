// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('stored:rows')
const write = makeFunctionReference<'mutation', {}, string>('stored:write')
const client: KitClient = {
	onUpdate(_ref, _args, receive) {
		queueMicrotask(() => receive([]))
		const off = () => {}
		return Object.assign(off, { unsubscribe: off, getCurrentValue: () => [] })
	},
	connectionState: () => ({ isWebSocketConnected: false }),
	async mutation() {
		throw new Error('offline write must not send')
	},
}

for (const kind of storageKinds)
	for (const owner of ['kit', 'standalone'] as const)
		test(`${kind} ${owner}: stored confirms durable admission while the native reply stays pending`, async () => {
			const storage = await testStorage(kind)
			const options = {
				client,
				adapter: storage.store,
				scope: 'A',
				id: 'rows',
				query,
				mutations: { write },
			}
			const kit = owner === 'kit' ? createKit(options) : undefined
			const rows = kit ? kit.collection(options) : kitCollection(options)
			const close = () => (kit ? kit.close() : rows.utils.close())
			try {
				await rows.preload()
				const reply = rows.mutations.write({})
				let settled = false
				void reply.then(
					() => {
						settled = true
					},
					() => {
						settled = true
					},
				)
				expect(reply.stored).toBeInstanceOf(Promise)
				await reply.stored
				expect(await storage.store.outbox!('A', (state) => state.entries.length)).toBe(1)
				expect(settled).toBe(false)
				await close()
				await expect(reply).rejects.toMatchObject({ code: 'WRITE_STORED_ON_CLOSE' })
				await expect(reply.stored).resolves.toBeUndefined()
				const refused = rows.mutations.write({})
				await expect(refused).rejects.toThrow(/closed/i)
				await expect(refused.stored).rejects.toThrow(/closed/i)
			} finally {
				await close().catch(() => {})
				await storage.cleanup()
			}
		})
