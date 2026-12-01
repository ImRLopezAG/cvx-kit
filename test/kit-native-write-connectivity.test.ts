// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('connectivity:rows')
const write = makeFunctionReference<'mutation', {}, null>('connectivity:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const sdk of ['simple', 'react'] as const) {
	test(`${sdk}: transport remains online during a native sent write`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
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
			void rows.mutations.write({}).catch(() => {})
			await expect.poll(() => net.mutations().length).toBe(1)
			expect(rows.utils.getWriteState().online).toBe(true)
			expect(rows.utils.getWriteState()).toMatchObject({ canDeliver: false })
			expect(rows.utils.getWriteState().pending.map((entry) => entry.status)).toEqual(['sent'])
			// Transport display must never release a second queued write through the overlay gate.
			void rows.mutations.write({}).catch(() => {})
			await tick()
			await rows.utils.flushWrites()
			expect(net.mutations()).toHaveLength(1)
			net.disconnect()
			expect(rows.utils.getWriteState()).toMatchObject({ online: false, canDeliver: false })
		} finally {
			await kit.close()
			await net.client.close()
		}
	})

	test(`${sdk}: refreshed token keeps transport online while delivery waits for confirmation`, async () => {
		const net = nativeClient(sdk)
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
