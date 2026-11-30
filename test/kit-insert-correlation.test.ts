// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters -- Controlled query transport sends only this fixture's rows and pages. */
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type PaginationResult } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
type Row = { _id: string; name: string; clientKey?: string }
const query = makeFunctionReference<'query', {}, Row[]>('rows:list')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	PaginationResult<Row>
>('rows:pages')
const mutation = makeFunctionReference<'mutation', {}, { id: string }>('rows:create')
for (const kind of storageKinds)
	for (const custom of [false, true])
		test(`${kind}: unresolved insert correlates at most one row while unrelated rows remain live, custom=${custom}`, async () => {
			const s = await testStorage(kind)
			let server: Row[] = [{ _id: 'base', name: 'base' }]
			const watches: (() => void)[] = []
			let sent = false
			const transport = {
				onUpdate(ref: typeof query, _a: unknown, yes: (rows: unknown) => void) {
					const notify = () =>
						yes(Object.is(ref, pages) ? { page: server, continueCursor: '', isDone: true } : server)
					watches.push(notify)
					queueMicrotask(notify)
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
				query: async () => server,
				mutation: () => {
					sent = true
					return new Promise(() => {})
				},
			}
			// SAFETY: the transport implements just these declared list, page and create refs.
			const client = transport as KitClient
			const paged = kitCollection({
				id: 'pages',
				query: pages,
				pageSize: 10,
				client,
				scope: 'correlate',
				adapter: s.store,
			})
			const c = kitCollection({
				id: 'rows',
				query,
				client,
				scope: 'correlate',
				adapter: s.store,
				mutations: {
					create: {
						mutation,
						matches: custom
							? (row: Row, predicted: Row) => row.clientKey === predicted.clientKey
							: undefined,
						optimistic: (_a, tx) => {
							const row: Row = { _id: tx.localId(), name: 'mine', clientKey: 'my-key' }
							tx.insert(row)
							tx.in(paged).insert(row)
						},
					},
				},
			})
			try {
				await paged.preload()
				await paged.utils.awaitSync()
				await c.preload()
				await c.utils.awaitSync()
				void c.mutations.create().catch(() => {})
				await expect.poll(() => sent).toBe(true)
				for (let i = 0; i < 3; i++) {
					server = [...server, { _id: 'other-' + i, name: 'other' }]
					for (const notify of watches) notify()
					for (const source of [c, paged])
						await expect.poll(() => source.has('other-' + i)).toBe(true)
				}
				server = [
					...server,
					{ _id: 'own', name: custom ? 'server-edited' : 'mine', clientKey: 'my-key' },
					{ _id: 'identical', name: 'mine', clientKey: 'my-key' },
				]
				for (const notify of watches) notify()
				for (const source of [c, paged]) {
					await expect.poll(() => source.toArray.length).toBe(6)
					expect(['own', 'identical'].filter((id) => source.has(id))).toHaveLength(1)
					expect(source.utils.getState().status).toBe('live')
				}
			} finally {
				await c.utils.close()
				await s.cleanup()
			}
		})
