// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number; id?: number } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('handoff:page')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} pending pagination reuses the confirmed first answer when opening scope`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: null })
		const rows = kit.collection({ id: 'rows', query, pageSize: 10 })
		try {
			rows.startSyncImmediate()
			net.open()
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await tick()
			await expect.poll(() => net.adds().length).toBe(1)
			const first = net.adds()[0]
			net.transition(first.queryId, 'success', {
				page: [{ _id: 'server' }],
				continueCursor: 'done',
				isDone: true,
			})
			await tick()
			await kit.setScope('A')
			await tick()
			// Opening a scope after SDK confirmation must adopt the cached answer,
			// rather than issue a fresh pagination id and wait another network RTT.
			expect(net.adds()).toHaveLength(1)
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['server'])
			expect(rows.utils.getState().status).toBe('live')
		} finally {
			await kit.close()
			await net.client.close()
		}
	})
