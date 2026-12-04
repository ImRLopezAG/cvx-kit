// @vitest-environment node
import { makeFunctionReference } from 'convex/server'
import { expect, test } from 'vite-plus/test'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20))
// The storage failure is handled in the engine; the SDK only delivers answers.
for (const sdk of ['react'] as const)
	test(`${sdk}: post-open storage failure does not revalidate answers or become a server refusal`, async () => {
		const net = nativeClient(sdk),
			raw = memoryAdapter()
		let failing = false
		const atomic = raw.withScopeEpoch!.bind(raw)
		raw.withScopeEpoch = (scope, epoch) => {
			const bound = atomic(scope, epoch)
			return {
				...bound,
				pending: async (target) => {
					if (failing) throw new Error('active metadata unavailable')
					return bound.pending(target)
				},
			}
		}
		const messages: unknown[] = []
		const registry = openedScopeRegistry({
			adapter: raw,
			deployment: 'storage-failure',
			channel: {
				subscribe: () => () => {},
				publish: (message) => {
					messages.push(message)
				},
			},
		})
		await registry.activate('A')
		const kit = createKit({ client: net.client, adapter: registry.adapter, scope: 'A' })
		const rows = kit.collection({
			id: 'rows',
			query: makeFunctionReference<'query', {}, { _id: string }[]>('active:rows'),
		})
		rows.startSyncImmediate()
		net.open()
		try {
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await tick()
			const id = net.adds().at(-1)!.queryId
			net.transition(id, 'success', [{ _id: 'current' }])
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['current'])
			await kit.setScope('A')
			await rows.utils.awaitSync()
			messages.length = 0
			failing = true
			net.transition(id, 'success', [{ _id: 'unchecked' }])
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['unchecked'])
			expect(rows.utils.getState().status).toBe('live')
			expect(rows.utils.getState().error).toBeUndefined()
			expect(await raw.pending('A')).toEqual([])
			expect(messages).toEqual([])
			failing = false
			net.transition(id, 'success', [{ _id: 'recovered' }])
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['recovered'])
			expect(rows.utils.getState().status).toBe('live')
		} finally {
			failing = false
			await kit.close().catch(() => {})
			await net.client.close()
			registry.close()
		}
	})
