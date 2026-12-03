// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
type Row = { _id: string; name: string }
const query = makeFunctionReference<'query', {}, Row[]>('close:rows')
const mutation = makeFunctionReference<'mutation', { name: string }, null>('close:write')
for (const kind of storageKinds)
	for (const mode of ['kit', 'standalone'] as const)
		test(`${kind} ${mode}: close after native results cancels unfinished presentations together`, async () => {
			const fixture = await testStorage(kind)
			// SAFETY: the controlled transport serves only the declared row and write references.
			const client = {
				onUpdate(_ref: typeof query, _args: Record<string, never>, yes: (rows: Row[]) => void) {
					queueMicrotask(() => yes([{ _id: 'row', name: 'base' }]))
					const off = () => {}
					return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
				},
				query: () => new Promise<Row[]>(() => {}),
				mutation: async () => null,
			} as KitClient
			const options = { client, adapter: fixture.store, scope: 'A', auth: false }
			const kit = mode === 'kit' ? createKit(options) : undefined
			const definition = {
				id: 'rows',
				query,
				mutations: {
					write: {
						mutation,
						optimistic: (args: { name: string }, tx: import('../src/sync').KitEditor<Row>) =>
							tx.update('row', (row) => {
								row.name = args.name
							}),
					},
				},
			}
			const rows = kit ? kit.collection(definition) : kitCollection({ ...options, ...definition })
			const close = () => (kit ? kit.close() : rows.utils.close())
			try {
				await rows.preload()
				await rows.utils.awaitSync()
				const replies = [1, 2, 3].map((index) => rows.mutations.write({ name: 'edit-' + index }))
				await expect(Promise.all(replies)).resolves.toEqual([null, null, null])
				await expect(close()).resolves.toBeUndefined()
				for (const reply of replies) await expect(reply).resolves.toBeNull()
			} finally {
				await close().catch(() => {})
				await fixture.cleanup()
			}
		})
