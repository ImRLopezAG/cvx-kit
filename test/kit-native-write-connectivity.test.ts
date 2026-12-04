// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('connectivity:rows')
const write = makeFunctionReference<'mutation', {}, null>('connectivity:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

// One SDK per case, alternating.
const other = (sdk: 'simple' | 'react') => (sdk === 'simple' ? 'react' : 'simple')
for (const sdk of ['simple'] as const) {
	test(`${sdk}: transport remains online during a native sent write`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		const frames: boolean[] = []
		let off = () => {}
		try {
			void rows.preload().catch(() => {})
			await tick()
			net.open()
			net.client.setAuth(
				async () => 'token-A',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			off = rows.utils.subscribeWrites(() => frames.push(rows.utils.getWriteState().canDeliver))
			const reply = rows.mutations.write({})
			await reply.stored
			await expect.poll(() => net.mutations().length).toBe(1)
			expect(rows.utils.getWriteState().online).toBe(true)
			expect(rows.utils.getWriteState()).toMatchObject({ canDeliver: true, pauseReason: 'none' })
			expect(rows.utils.getWriteState().pending.map((entry) => entry.status)).toEqual(['sent'])
			// Authority stays available while the first native call owns this target's order.
			const second = rows.mutations.write({})
			await second.stored
			await tick()
			expect(net.mutations()).toHaveLength(1)
			expect(rows.utils.getWriteState()).toMatchObject({ canDeliver: true, pendingCount: 2 })
			net.resolveMutation()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await reply
			await expect.poll(() => net.mutations().length).toBe(2)
			net.resolveMutation()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await second
			await expect.poll(() => rows.utils.getWriteState().pendingCount).toBe(0)
			expect(frames.length).toBeGreaterThan(0)
			expect(frames.every(Boolean)).toBe(true)
			off()
			net.disconnect()
			expect(rows.utils.getWriteState()).toMatchObject({
				online: false,
				canDeliver: false,
				pauseReason: 'offline',
			})
		} finally {
			off()
			await kit.close()
			await net.client.close()
		}
	})

	test(`${other(sdk)}: refreshed token keeps transport online while delivery waits for confirmation`, async () => {
		const net = nativeClient(other(sdk))
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		let refresh!: (token: string) => void
		const fresh = new Promise<string>((resolve) => {
			refresh = resolve
		})
		try {
			void rows.preload().catch(() => {})
			await tick()
			net.open()
			net.client.setAuth(
				({ forceRefreshToken }) => (forceRefreshToken ? fresh : Promise.resolve('cached-A')),
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			refresh('fresh-A')
			await tick()
			expect(rows.utils.getWriteState()).toMatchObject({ online: true, canDeliver: false })
			await rows.utils.flushWrites()
			expect(net.mutations()).toHaveLength(0)
			net.transition(net.adds().at(-1)!.queryId, 'success', [], undefined, true)
			await expect
				.poll(() => rows.utils.getWriteState())
				.toMatchObject({ online: true, canDeliver: true })
			void rows.mutations.write({}).catch(() => {})
			await expect.poll(() => net.mutations().length).toBe(1)
		} finally {
			await kit.close()
			await net.client.close()
		}
	})
}
