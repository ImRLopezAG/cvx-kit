// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { expect, test, vi } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('providerAuthReturn:rows')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

for (const sdk of ['simple', 'react'] as const)
	for (const reconfigureProvider of [false, true])
		test(`${sdk}: KitScope ${reconfigureProvider ? 'provider reconfiguration explicitly closes scope' : 'unchanged provider retains scope during native auth reset'}`, async () => {
			const net = nativeClient(sdk)
			const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
			const rows = kit.collection({ id: 'rows', query })
			const scopes = vi.spyOn(kit, 'setScope')
			// SAFETY: the React branch is the actual native React client; the simple branch supplies
			// the provider's documented setAuth/clearAuth interface.
			const client =
				sdk === 'simple'
					? {
							setAuth: net.client.setAuth.bind(net.client),
							clearAuth: () =>
								net.client.setAuth(
									async () => null,
									() => {},
								),
						}
					: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
			let release!: (token: string) => void
			const replacement = new Promise<string>((resolve) => {
				release = resolve
			})
			let fetchAccessToken = async () => 'initial-A'
			const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
			const root = createRoot(document.createElement('div'))
			const render = () =>
				root.render(
					createElement(
						ConvexProviderWithAuth,
						{ client, useAuth },
						createElement(KitScope, { kit, scope: 'A', identity: 'viewer-A' }),
					),
				)
			try {
				await act(async () => {
					render()
					await pause()
				})
				void rows.preload().catch(() => {})
				await pause()
				net.open()
				await act(async () => {
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'saved-A' }])
					await pause()
				})
				await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
				const frames: { rows: string[]; online: boolean }[] = []
				const read = () =>
					frames.push({
						rows: rows.toArray.map((row) => row._id),
						online: rows.utils.getWriteState().online,
					})
				const changes = rows.subscribeChanges(read)
				const writes = rows.utils.subscribeWrites(read)
				scopes.mockClear()
				try {
					await act(async () => {
						if (reconfigureProvider) {
							fetchAccessToken = () => replacement
							render()
						} else {
							client.clearAuth()
							// The simple SDK bridge clears through an asynchronous null token.
							// Let it apply before replacing its fetcher with the gated return.
							await pause()
							net.client.setAuth(
								() => replacement,
								() => {},
							)
						}
						await pause()
					})
					read()
					expect.soft(rows.utils.getWriteState().online).toBe(true)
					expect.soft(frames.every((frame) => frame.online)).toBe(true)
					if (reconfigureProvider) {
						// ConvexProviderWithAuth declares a new auth context loading. KitScope
						// requests null even though the eventual token viewer will be the same.
						expect(scopes.mock.calls.some(([scope]) => scope === null)).toBe(true)
						expect(rows.toArray).toEqual([])
						expect(rows.utils.getState().status).not.toBe('live')
					} else {
						expect(scopes.mock.calls.some(([scope]) => scope === null)).toBe(false)
						expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved-A'])
						expect.soft(rows.utils.getState().status).toBe('historical')
						expect
							.soft(frames.every((frame) => frame.rows.join() === 'saved-A' && frame.online))
							.toBe(true)
					}
					await act(async () => {
						release('returned-A')
						await pause()
					})
					await act(async () => {
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'returned-A' }])
						await pause()
					})
					await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['returned-A'])
					await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
				} finally {
					changes.unsubscribe()
					writes()
				}
			} finally {
				release('returned-A')
				await act(async () => {
					root.unmount()
					await pause()
				})
				await kit.close()
				await net.client.close()
				scopes.mockRestore()
			}
		})
