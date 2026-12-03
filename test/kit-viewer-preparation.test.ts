// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('viewer:rows')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} confirmed viewer preparation survives reconnect and rejects a replacement token`, async () => {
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
			await expect.poll(() => calls).toContainEqual(['A', true])
			net.disconnect()
			await tick()
			await kit.setScope(null)
			await kit.setScope('B')
			expect(calls.at(-1)).toEqual(['B', true])
			await net.reconnect()
			net.client.setAuth(
				async () => 'b',
				() => {},
			)
			await tick()
			await kit.setScope('C')
			expect(calls.at(-1)).toEqual(['C', false])
		} finally {
			await kit.close()
			await net.client.close()
		}
	})
