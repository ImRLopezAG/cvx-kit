// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('reconcile:rows')
const write = makeFunctionReference<'mutation', {}, null>('reconcile:write')
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: a subsequently settled request clears its reconciliation failure`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A', auth: false })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		const ready = rows.preload()
		net.open()
		await expect.poll(() => net.adds().length).toBe(1)
		net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'one' }])
		await ready
		await rows.utils.awaitSync()
		// SAFETY: the test injects one private timestamp failure into the actual SDK.
		type NativeTimestamp = { lessThanOrEqual(other: NativeTimestamp): boolean }
		type TimestampClient = { remoteQuerySet: { timestamp(): NativeTimestamp } }
		const native: object = net.client
		// SAFETY: installed SDK fixtures expose the simple client or React sync field.
		const internals = native as { client?: TimestampClient; sync?: TimestampClient }
		const base = (internals.client ?? internals.sync)!
		const reply = rows.mutations.write({})
		await expect.poll(() => net.mutations().length).toBe(1)
		const timestamp = vi.spyOn(base.remoteQuerySet, 'timestamp').mockImplementationOnce(() => {
			throw new Error('temporary SDK timestamp failure')
		})
		try {
			await expect
				.poll(() => rows.utils.getState().error)
				.toMatchObject({ code: 'NATIVE_RECONCILIATION_FAILED' })
			timestamp.mockRestore()
			net.resolveMutation()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await expect(reply).resolves.toBeNull()
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			expect(rows.utils.getState().error).toBeUndefined()
		} finally {
			timestamp.mockRestore()
			await kit.close()
			await net.client.close()
		}
	})
