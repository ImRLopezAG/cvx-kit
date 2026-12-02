// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { KitScope } from '../src/react/kit-scope'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
vi.mock('convex/react', async (original) => ({
	...(await original<object>()),
	useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
}))
const query = makeFunctionReference<'query', {}, { _id: string }[]>('remount:rows')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} remount changing grants retains confirmed viewer during transport resync`, async () => {
		const net = nativeClient(sdk)
		const calls: [string, boolean][] = []
		const kit = createKit({
			client: net.client,
			scope: 'A',
			adapter: memoryAdapter(),
			beforeScope: (scope, { confirmed }) => {
				calls.push([scope, confirmed])
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		const root = createRoot(document.createElement('div'))
		try {
			rows.startSyncImmediate()
			net.open()
			await tick()
			net.client.setAuth(
				async () => 'a',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			// Display may precede the simple SDK's batched confirmed-preparation callback.
			await expect.poll(() => calls.at(-1)).toEqual(['A', true])
			await act(async () => {
				root.render(createElement(KitScope, { kit, scope: 'A', identity: 'viewer', key: 'first' }))
				await tick()
			})
			net.disconnect()
			await tick()
			await act(async () => {
				root.render(
					createElement(KitScope, { kit, scope: 'B', identity: 'viewer', key: 'replacement' }),
				)
				await tick()
			})
			await expect.poll(() => calls.at(-1)).toEqual(['B', true])
			expect(rows.utils.getState().status).not.toBe('live')
		} finally {
			await act(async () => root.unmount())
			await kit.close()
			await net.client.close()
		}
	})
