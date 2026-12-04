// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.
const mutation = makeFunctionReference<'mutation', {}, null>('retained:write')
const query = makeFunctionReference<'query', {}, { _id: string }[]>('retained:rows')
// One SDK per case, alternating.
for (const sdk of ['simple'] as const) {
	test(`${sdk} scope opening retains the pending subscription without another round trip`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ auth: false, client: net.client, scope: null })
		const rows = kit.collection({ id: 'rows', query })
		const ready = rows.preload()
		net.open()
		net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
		await ready
		const adds = net.adds().length
		await kit.setScope('a')
		await new Promise((resolve) => setImmediate(resolve))
		expect(net.removes()).toHaveLength(0)
		expect(net.adds()).toHaveLength(adds)
		await rows.utils.awaitSync()
		expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
		await kit.close()
		await net.client.close()
	})
}

for (const sdk of ['react'] as const)
	test(`${sdk} rejected release retains the live subscription`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ auth: false, client: net.client, scope: 'a' })
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		const ready = rows.preload()
		net.open()
		const id = net.adds()[0].queryId
		net.transition(id, 'success', [{ _id: 'before' }])
		await ready
		void rows.mutations.write().catch(() => {})
		await expect.poll(() => net.mutations().length).toBe(1)
		try {
			await expect(rows.utils.release()).rejects.toThrow('pending session writes')
			expect(net.removes()).toHaveLength(0)
			net.transition(id, 'success', [{ _id: 'after' }])
			await new Promise((resolve) => setImmediate(resolve))
			expect(rows.toArray.map((row) => row._id)).toEqual(['after'])
		} finally {
			net.rejectMutation()
			await kit.close()
			await net.client.close()
		}
	})
