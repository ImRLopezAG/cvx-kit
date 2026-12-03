// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('switch:evidence')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { numItems: number; cursor: string | null } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('switch:evidencePages')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const) {
	for (const paginated of [false, true])
		test.each(storageKinds)(
			`${sdk} %s ${paginated ? 'pages' : 'list'} hides inherited cache until identity confirmation`,
			async (kind) => {
				const fixture = await testStorage(kind),
					net = nativeClient(sdk)
				const prepare = vi.fn()
				const kit = createKit({
					client: net.client,
					adapter: fixture.store,
					scope: 'A',
					beforeScope: prepare,
				})
				const rows = paginated
					? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
					: kit.collection({ id: 'rows', query })
				const value = (id: string) =>
					paginated ? { page: [{ _id: id }], continueCursor: '', isDone: true } : [{ _id: id }]
				try {
					const ready = rows.preload()
					net.open()
					net.client.setAuth(
						async () => 'initial-A-token',
						() => {},
					)
					await tick()
					await expect.poll(() => net.adds().length).toBeGreaterThan(0)
					net.transition(net.adds()[0]!.queryId, 'success', value('A'))
					await ready
					await rows.utils.awaitSync()
					// Preparation samples the SDK at invocation; A is already confirmed here.
					expect(prepare).toHaveBeenCalledWith('A', { confirmed: true })
					if (!paginated)
						await fixture.store.write(
							'B',
							JSON.stringify([
								1,
								'B',
								'collection',
								'switch:evidence',
								'rows',
								null,
								'',
								'{}',
								true,
							]),
							'[{"_id":"B-saved"}]',
						)
					const frames: string[][] = []
					const change = rows.subscribeChanges(() =>
						frames.push(rows.toArray.map((row) => row._id)),
					)
					const off = rows.utils.subscribeState(() =>
						frames.push(rows.toArray.map((row) => row._id)),
					)
					await kit.setScope(null)
					net.client.setAuth(
						async () => 'B-token',
						() => {},
					)
					await tick()
					await tick()
					await kit.setScope('B')
					expect(prepare).toHaveBeenLastCalledWith('B', { confirmed: false })
					await tick()
					await tick()
					expect(frames.flat()).not.toContain('A')
					expect(rows.utils.getState().status).not.toBe('live')
					expect(rows.toArray).toEqual([]) // B has no initial designation and is not confirmed.
					net.transition(net.adds().at(-1)!.queryId, 'success', value('B'))
					await rows.utils.awaitSync()
					expect(rows.toArray.map((row) => row._id)).toEqual(['B'])
					expect(rows.utils.getState().status).toBe('live')
					off()
					change.unsubscribe()
				} finally {
					await kit.close()
					await net.client.close()
					await fixture.cleanup()
				}
			},
		)
	test(`${sdk} same identity partition opens from the retained result without another query`, async () => {
		const prepare = vi.fn()
		const net = nativeClient(sdk),
			kit = createKit({ client: net.client, scope: 'A', beforeScope: prepare }),
			rows = kit.collection({ id: 'rows', query })
		try {
			const ready = rows.preload()
			net.open()
			net.client.setAuth(
				async () => 'initial-A-token',
				() => {},
			)
			await tick()
			await expect.poll(() => net.adds().length).toBeGreaterThan(0)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'same-viewer' }])
			await ready
			const adds = net.adds().length
			await kit.setScope('A:grants2')
			expect(prepare).toHaveBeenLastCalledWith('A:grants2', { confirmed: true })
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['same-viewer'])
			expect(net.adds()).toHaveLength(adds)
			expect(net.removes()).toHaveLength(0)
		} finally {
			await kit.close()
			await net.client.close()
		}
	})
}
