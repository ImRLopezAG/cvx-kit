// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { createLiveQueryCollection } from '@tanstack/db'
import { useLiveQuery } from '@tanstack/react-db'
import { ConvexProviderWithAuth } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { IDBFactory } from 'fake-indexeddb'
import { expect, test } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit, openedScopeRegistry, ScopeRetiredError } from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('storageRetirement:rows')
const write = makeFunctionReference<'mutation', {}, null>('storageRetirement:write')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function completed<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error)
	})
}

for (const sdk of ['simple', 'react'] as const)
	for (const replacement of ['delete', 'upgrade'] as const)
		test(`${sdk} mounted KitScope ${replacement}: retains stale source and dependent rows until explicit storage recovery`, async () => {
			const indexedDB = new IDBFactory()
			const name = crypto.randomUUID()
			const raw = await indexedDbAdapter({ indexedDB, name })
			const registry = openedScopeRegistry({ adapter: raw, deployment: 'storage-retirement' })
			const net = nativeClient(sdk)
			const errors: unknown[] = []
			const kit = createKit({
				client: net.client,
				adapter: registry.adapter,
				scope: null,
				beforeScope: async (scope, { confirmed }) => {
					if (!confirmed) return
					await registry.purgeOtherScopes({ keep: scope })
					await registry.activate(scope)
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
			const dependent = derived.subscribeChanges(() => {})
			let rendered: string[] = []
			function Screen() {
				const result = useLiveQuery(derived)
				useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
				useSyncExternalStore(rows.utils.subscribeWrites, rows.utils.getWriteState)
				rendered = result.data.map((row) => row._id)
				return null
			}
			// SAFETY: nativeClient constructs the real React SDK in this branch; the
			// simple SDK supplies the provider's public auth methods through a bridge.
			const client =
				sdk === 'simple'
					? {
							setAuth: net.client.setAuth.bind(net.client),
							clearAuth: () => net.client.setAuth(async () => null),
						}
					: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
			const fetchAccessToken = async () => 'token-A'
			const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
			const root = createRoot(document.createElement('div'))
			let upgraded: IDBDatabase | undefined
			try {
				await act(async () => {
					flushSync(() =>
						root.render(
							createElement(
								ConvexProviderWithAuth,
								{ client, useAuth },
								createElement(KitScope, {
									kit,
									scope: 'A',
									identity: 'A',
									onError: (cause) => errors.push(cause),
								}),
								createElement(Screen),
							),
						),
					)
					await pause()
				})
				await act(async () => {
					net.open()
					await expect.poll(() => net.adds().length).toBeGreaterThan(0)
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live-A' }])
					await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
					await rows.utils.awaitSync()
					await derived.preload()
					await pause()
				})
				await expect.poll(() => rendered).toEqual(['live-A'])
				expect(rows.utils.getState().status).toBe('live')
				expect(rows.utils.getWriteState().canDeliver).toBe(true)
				expect(derived.toArray.map((row) => row._id)).toEqual(['live-A'])
				expect(errors).toEqual([])

				// Retire the real storage connection without a write or setScope call.
				await act(async () => {
					if (replacement === 'upgrade') {
						const request = indexedDB.open(name, 4)
						request.onupgradeneeded = () => request.result.createObjectStore('future')
						upgraded = await completed(request)
					} else await completed(indexedDB.deleteDatabase(name))
					await pause()
					await pause()
				})
				await expect.poll(() => errors.length).toBe(1)
				expect(errors[0]).toBeInstanceOf(ScopeRetiredError)
				expect(errors[0]).toMatchObject({ code: 'SCOPE_RETIRED', storageReplaced: true })
				expect
					.soft({
						status: rows.utils.getState().status,
						rows: rows.toArray.map((row) => row._id),
						dependent: derived.toArray.map((row) => row._id),
						rendered,
						storageUnavailable: rows.utils.getWriteState().storageUnavailable,
						pauseReason: rows.utils.getWriteState().pauseReason,
						canDeliver: rows.utils.getWriteState().canDeliver,
					})
					.toEqual({
						status: 'stale',
						rows: ['live-A'],
						dependent: ['live-A'],
						rendered: ['live-A'],
						storageUnavailable: true,
						pauseReason: 'storage',
						canDeliver: false,
					})
				const reply = rows.mutations.write({})
				await Promise.all([
					expect
						.soft(reply)
						.rejects.toMatchObject({ code: 'SCOPE_RETIRED', storageReplaced: true }),
					expect
						.soft(reply.stored)
						.rejects.toMatchObject({ code: 'SCOPE_RETIRED', storageReplaced: true }),
				])
				expect(net.mutations()).toHaveLength(0)
				expect(errors).toHaveLength(1)

				// Explicit same-scope retry runs confirmed preparation and activation.
				await act(async () => {
					await kit.setScope('A')
					await rows.utils.awaitSync()
					await pause()
				})
				await expect.poll(() => rows.utils.getState().status).toBe('live')
				expect(rows.utils.getWriteState()).toMatchObject({
					storageUnavailable: false,
					canDeliver: true,
				})
				expect(rows.toArray.map((row) => row._id)).toEqual(['live-A'])
				expect(derived.toArray.map((row) => row._id)).toEqual(['live-A'])
				await expect.poll(() => rendered).toEqual(['live-A'])
				expect(net.mutations()).toHaveLength(0)
				expect(errors).toHaveLength(1)
			} finally {
				await act(async () => {
					root.unmount()
					await pause()
				})
				dependent.unsubscribe()
				await derived.cleanup()
				await kit.close().catch(() => {})
				await net.client.close()
				registry.close()
				upgraded?.close()
				await raw.close()
			}
		})
