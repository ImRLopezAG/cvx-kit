// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection } from '../src/sync'
import { LocalClientError } from '../src/sync/client'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:optimistic')
const mutation = makeFunctionReference<'mutation', {}, null>('rows:write')

test.each(storageKinds)(
	'%s native optimistic positives cannot retire uncertain commands or enter snapshots',
	async (kind) => {
		const fixture = await testStorage(kind)
		const net = nativeClient('react')
		const scope = 'optimistic-evidence'
		const sent: DeliveryWrite = {
			id: 'sent',
			name: 'rows:write',
			args: '{}',
			fingerprint: 'rows\nwrite\nrows:write',
			createdAt: 1,
			collectionId: 'rows',
			targets: ['rows'],
			delivery: 'sent',
			sentBy: 'previous',
		}
		await fixture.store.outbox!(scope, (state) => {
			state.entries.push(sent)
		})
		const rows = kitCollection({
			id: 'rows',
			scope,
			adapter: fixture.store,
			client: net.client,
			query,
			mutations: {
				write: { mutation, landed: (_args, result) => result.some((row) => row._id === 'landed') },
			},
		})
		try {
			void rows.preload().catch(() => {})
			net.open()
			const id = net.adds()[0]!.queryId
			net.transition(id, 'success', [])
			await rows.utils.awaitSync()
			await expect
				.poll(
					() =>
						rows.utils.getWriteState().pending.filter((entry) => entry.status === 'uncertain')
							.length,
				)
				.toBe(1)
			let failure: unknown
			void net.client
				.mutation(
					mutation,
					{},
					{
						optimisticUpdate(store) {
							store.setQuery(query, {}, [{ _id: 'landed' }])
						},
					},
				)
				.catch((error) => {
					failure = error
				})
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(failure).toBeInstanceOf(LocalClientError)
			expect(rows.toArray).toEqual([])
			expect(await fixture.store.outbox!(scope, (state) => state.entries.length)).toBe(1)
			expect(net.mutations()).toHaveLength(0)
			expect(JSON.stringify(await fixture.store.entries(scope))).not.toContain('landed')
			net.transition(id, 'success', [{ _id: 'landed' }])
			await expect.poll(() => rows.utils.getWriteState().pendingCount).toBe(0)
			expect(net.mutations()).toHaveLength(0)
		} finally {
			await rows.utils.close()
			await net.client.close()
			await fixture.cleanup()
		}
	},
)
