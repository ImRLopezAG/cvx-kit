// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters -- The controlled transport only implements the declared test references. */
import { expect, test, vi } from 'vite-plus/test'
import { ConvexError } from 'convex/values'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
type Row = { _id: string; name: string }
const query = makeFunctionReference<'query', {}, Row[]>('rows:list')
const mutation = makeFunctionReference<'mutation', {}, { id: string }>('rows:create')
for (const kind of storageKinds)
	for (const subscriptionFirst of [false, true])
		test(`${kind}: unavailable ledger result refreshes create without invoking key, subscription first=${subscriptionFirst}`, async () => {
			const s = await testStorage(kind)
			let receive!: (rows: Row[]) => void
			let reject!: (error: Error) => void
			let reads = 0,
				keys = 0
			const server = [{ _id: 'server', name: 'created' }]
			const transport = {
				onUpdate(_r: unknown, _a: unknown, yes: typeof receive) {
					receive = yes
					queueMicrotask(() => yes([]))
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
				query: async () => {
					reads++
					return server
				},
				mutation: (_r: unknown, args: { _sync: { clientId: string; seq: number } }) =>
					new Promise((_yes, no) => {
						reject = () => no(new ConvexError({ _sync: 'already-applied', ...args._sync }))
					}),
			}
			// SAFETY: this transport accepts only the declared list and create references.
			const client = transport as KitClient
			const c = kitCollection({
				id: 'rows',
				scope: 'ack-key',
				query,
				client,
				adapter: s.store,
				serverLedger: true,
				mutations: {
					create: {
						mutation,
						key: (result) => {
							keys++
							return result.id
						},
						optimistic: (_args, tx) => tx.insert({ _id: tx.localId(), name: 'created' }),
					},
				},
			})
			try {
				await c.preload()
				await c.utils.awaitSync()
				const result = c.mutations.create()
				void result.catch(() => {})
				await expect.poll(() => !!reject).toBe(true)
				if (subscriptionFirst) receive(server)
				let settled = false
				void result
					.finally(() => {
						settled = true
					})
					.catch(() => {})
				reject(new Error())
				await c.utils.flushWrites()
				// A duplicate ledger acknowledgement has no return value. Keep the
				// receipt available for a delayed peer's real reply, while refreshing rows.
				expect(settled).toBe(false)
				const afterRetention = Date.now() + 5 * 60000 + 1
				const clock = vi.spyOn(Date, 'now').mockReturnValue(afterRetention)
				try {
					await c.utils.flushWrites()
					await expect(result).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
				} finally {
					clock.mockRestore()
				}

				expect(keys).toBe(0)
				expect(reads).toBeGreaterThan(0)
				expect(c.toArray.map((row) => row._id)).toEqual(['server'])
				expect(c.utils.getWriteState().failed).toEqual([])
			} finally {
				await c.utils.close()
				await s.cleanup()
			}
		})
