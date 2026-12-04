// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { useLiveQuery } from '@tanstack/react-db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { convexToJson, type Value } from 'convex/values'
import { createKit, kitCollection, type KitClient } from '../src/sync'
import { testStorage } from './fixture-sync/stores'

type Row = { _id: string; name: string }
const query = makeFunctionReference<'query', {}, Row[]>('metadata:rows')
const rename = makeFunctionReference<'mutation', Row, null>('metadata:rename')
const batch = makeFunctionReference<'mutation', { rows: Row[] }, null>('metadata:batch')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
// Argument cleaning is engine logic; memory and one serialising durable store check the outbox.
for (const kind of ['memory', 'indexeddb'] as const)
	for (const owner of ['kit', 'standalone'] as const)
		test(`${kind} ${owner}: real useLiveQuery rows and nested row arrays are clean mutation arguments`, async () => {
			const storage = await testStorage(kind)
			const sent: Value[] = [],
				predicted: Value[] = []
			let finish!: () => void
			const native = new Promise<void>((resolve) => {
				finish = resolve
			})
			const original = { _id: 'a', name: 'Alice' }
			const client: KitClient = {
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([original]))
					const off = () => {}
					return Object.assign(off, { unsubscribe: off, getCurrentValue: () => [original] })
				},
				connectionState: () => ({ isWebSocketConnected: true }),
				async mutation(_ref, input) {
					convexToJson(input)
					sent.push(input)
					await native
					// SAFETY: this fixture only serves the two null-returning mutation refs.
					return null as Awaited<FunctionReturnType<typeof _ref>>
				},
			}
			const options = {
				client,
				adapter: storage.store,
				scope: 'A',
				id: 'rows',
				query,
				mutations: {
					rename: {
						mutation: rename,
						optimistic: (input: Row) => {
							predicted.push(input)
						},
					},
					batch: {
						mutation: batch,
						optimistic: (input: { rows: Row[] }) => {
							predicted.push(input)
						},
					},
				},
			}
			const kit = owner === 'kit' ? createKit(options) : undefined
			const rows = kit ? kit.collection(options) : kitCollection(options)
			let captured: Row | undefined
			function Screen() {
				const { data } = useLiveQuery((q) => q.from({ row: rows }))
				captured = data[0]
				return null
			}
			const root = createRoot(document.createElement('div'))
			try {
				await act(async () => {
					root.render(createElement(Screen))
					await tick()
				})
				await expect.poll(() => captured?.name).toBe('Alice')
				const row = captured!
				for (const key of ['$collectionId', '$key', '$origin', '$hasPendingWrites'])
					expect(Object.getOwnPropertyDescriptor(row, key)).toMatchObject({ enumerable: true })
				const first = rows.mutations.rename({ ...row, $key: 'a' })
				await first.stored
				const second = rows.mutations.batch({
					rows: [row, { ...row, name: 'Bob', $origin: 'remote' }],
				})
				await second.stored
				expect(predicted).toEqual([original, { rows: [original, { ...original, name: 'Bob' }] }])
				const entries = await storage.store.outbox!('A', (state) =>
					state.entries.map((entry) => entry.args),
				)
				expect(entries).toHaveLength(2)
				for (const entry of entries) expect(JSON.stringify(entry)).not.toContain('$collectionId')
				finish()
				await Promise.all([first, second])
				expect(sent).toEqual(predicted)
				expect(Object.keys(row)).toContain('$collectionId')
			} finally {
				finish()
				await act(async () => root.unmount())
				await (kit ? kit.close() : rows.utils.close())
				await storage.cleanup()
			}
		})
