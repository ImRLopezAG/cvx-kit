// @vitest-environment jsdom
import { act, createElement, useLayoutEffect, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { useLiveQuery } from '@tanstack/react-db'
import { IDBFactory } from 'fake-indexeddb'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'
import { nativeClient } from './fixture-sync/native-client'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('frames:rows')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
// Frame coherence is engine and React state; the SDK only supplies the query answer.
for (const sdk of ['react'] as const)
	for (const empty of [false, true])
		test(`${sdk} cold ${empty ? 'empty' : 'nonempty'} result and deleted-database signout commit coherent viewer frames`, async () => {
			const indexedDB = new IDBFactory(),
				name = crypto.randomUUID()
			const adapter = await indexedDbAdapter({ indexedDB, name })
			const net = nativeClient(sdk)
			const kit = createKit({ client: net.client, adapter, scope: 'A' })
			const rows = kit.collection({ id: 'rows', query })
			const frames: { status: string; count: number }[] = []
			const root = createRoot(document.createElement('div'))
			function Screen() {
				const state = useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
				const { data } = useLiveQuery((q) => q.from({ row: rows }))
				useLayoutEffect(() => {
					frames.push({ status: state.status, count: data.length })
				})
				return null
			}
			try {
				await act(async () => {
					root.render(createElement(Screen))
					await tick()
				})
				await act(async () => {
					net.open()
					await tick()
					net.client.setAuth(
						async () => 'token',
						() => {},
					)
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', empty ? [] : [{ _id: 'a' }])
					await tick()
				})
				await expect.poll(() => frames.some((f) => f.status === 'live')).toBe(true)
				expect(frames.filter((f) => f.status === 'live' && f.count !== (empty ? 0 : 1))).toEqual([])
				await act(async () => {
					await new Promise<void>((resolve, reject) => {
						const r = indexedDB.deleteDatabase(name)
						r.onsuccess = () => resolve()
						r.onerror = () => reject(r.error)
					})
					await tick()
				})
				frames.length = 0
				await act(async () => {
					await kit.setScope(null)
					await tick()
				})
				expect(frames.length).toBeGreaterThan(0)
				expect(frames.filter((f) => f.status === 'live')).toEqual([])
				expect(frames.at(-1)).toEqual({ status: 'loading', count: 0 })
			} finally {
				await act(async () => root.unmount())
				await kit.close()
				await net.client.close()
				await adapter.close()
			}
		})
