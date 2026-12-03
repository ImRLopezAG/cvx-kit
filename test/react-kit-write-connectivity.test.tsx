// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { expect, test } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('providerConnectivity:rows')
const write = makeFunctionReference<'mutation', {}, null>('providerConnectivity:write')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: real auth provider's second authentication does not display offline`, async () => {
		const net = nativeClient(sdk)
		const adapter = memoryAdapter()
		const kit = createKit({ client: net.client, adapter, scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		// SAFETY: the React branch constructs the provider's actual native React client.
		const client =
			sdk === 'simple'
				? {
						setAuth: net.client.setAuth.bind(net.client),
						clearAuth: () => net.client.setAuth(async () => null),
					}
				: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
		let release!: (token: string) => void
		const fresh = new Promise<string>((resolve) => {
			release = resolve
		})
		const requests: boolean[] = []
		const fetchAccessToken = async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => {
			requests.push(forceRefreshToken)
			return forceRefreshToken ? fresh : 'cached-viewer-A'
		}
		const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
		const root = createRoot(document.createElement('div'))
		try {
			await act(async () => {
				root.render(
					createElement(
						ConvexProviderWithAuth,
						{ client, useAuth },
						createElement(KitScope, { kit, scope: 'A', identity: 'A' }),
					),
				)
				await pause()
			})
			void rows.preload().catch(() => {})
			await pause()
			net.open()
			await act(async () => {
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
				await pause()
			})
			expect(requests).toEqual([false, true])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			// The cold lazy engine can attach its write target after the row shell becomes live.
			await expect.poll(() => rows.utils.getWriteState().online).toBe(true)
			const online: boolean[] = []
			const unsubscribe = rows.utils.subscribeWrites(() =>
				online.push(rows.utils.getWriteState().online),
			)
			try {
				await act(async () => {
					release('fresh-viewer-A')
					await pause()
				})
				expect(rows.utils.getWriteState()).toMatchObject({ online: true, canDeliver: false })
				const reply = rows.mutations.write({})
				void reply.catch(() => {})
				await expect(reply).rejects.toMatchObject({ code: 'VIEWER_UNCONFIRMED' })
				await expect(reply.stored).rejects.toMatchObject({ code: 'VIEWER_UNCONFIRMED' })
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(net.mutations()).toHaveLength(0)
				await act(async () => {
					net.transition(net.adds().at(-1)!.queryId, 'success', [], undefined, true)
					await pause()
				})
				await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
				const confirmed = rows.mutations.write({})
				void confirmed.catch(() => {})
				await confirmed.stored
				await expect.poll(() => net.mutations().length).toBe(1)
				net.rejectMutation()
				await expect(confirmed).rejects.toThrow('rejected')
				await rows.utils.flushWrites()
				expect(online).not.toContain(false)
			} finally {
				unsubscribe()
			}
		} finally {
			await act(async () => {
				root.unmount()
				await pause()
			})
			await kit.close()
			await net.client.close()
		}
	})
