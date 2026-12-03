// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('designation:rows')
const write = makeFunctionReference<'mutation', {}, null>('designation:write')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 30))
for (const sdk of ['simple', 'react'] as const)
	for (const mode of ['failed', 'superseded', 'departed'] as const)
		test(`${sdk} ${mode} revokes actual saved preview and admission`, async () => {
			const net = nativeClient(sdk),
				adapter = memoryAdapter()
			const key = JSON.stringify([
				1,
				'B',
				'collection',
				'designation:rows',
				'rows',
				null,
				'',
				'{}',
				true,
			])
			await adapter.write('B', key, '[{"_id":"saved-B"}]')
			let fail = mode === 'failed'
			const kit = createKit({
				client: net.client,
				adapter,
				scope: null,
				beforeScope: () => {
					if (fail) throw new Error('failed')
				},
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write } })
			try {
				if (mode === 'failed') {
					await expect(kit.setScope('A')).rejects.toThrow('failed')
					fail = false
					await kit.setScope('B')
				} else if (mode === 'superseded')
					await Promise.allSettled([kit.setScope('A'), kit.setScope('B')])
				else {
					await kit.setScope('A')
					await kit.setScope(null)
					await kit.setScope('B')
				}
				void rows.preload().catch(() => {})
				await tick()
				expect(kit.initialScope).toBeNull()
				expect(rows.toArray).toEqual([])
				const reply = rows.mutations.write({})
				await expect(reply.stored).rejects.toThrow('not confirmed')
				await expect(reply).rejects.toThrow('not confirmed')
				expect(await adapter.outbox!('B', (state) => state.entries.length)).toBe(0)
				expect(net.mutations()).toHaveLength(0)
			} finally {
				net.open()
				await kit.close()
				await net.client.close()
			}
		})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} first offline insert is visible to a dependent without anonymous rows`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({
			id: 'new',
			query,
			mutations: {
				write: {
					mutation: write,
					optimistic: (_args, edit) => edit.insert({ _id: 'predicted' }),
				},
			},
		})
		const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
		void dependent.preload().catch(() => {})
		try {
			await tick()
			expect(dependent.toArray).toEqual([])
			expect(rows.utils.getState().status).not.toBe('live')
			const reply = rows.mutations.write({})
			void reply.catch(() => {})
			await reply.stored
			await expect.poll(() => dependent.toArray.map((row) => row._id)).toEqual(['predicted'])
			expect(net.mutations()).toHaveLength(0)
			expect(rows.utils.getState().status).not.toBe('live')
		} finally {
			await dependent.cleanup()
			net.open()
			await kit.close()
			await net.client.close()
		}
	})
