// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type PaginationResult } from 'convex/server'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import { createSync, createMemoryPersistence } from '../src/sync'
type Row = { _id: string }
const ref = makeFunctionReference<'query', {}, Row[]>('failure:list')
const page = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	PaginationResult<Row>
>('failure:list')
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
function network() {
	const slots: { send(): void; fail(): void }[] = []
	const client: ConvexCollectionClient = {
		onUpdate(query, _args, receive, fail) {
			const slot = {
				send: () =>
					receive(
						query === ref
							? [{ _id: 'server' }]
							: { page: [{ _id: 'server' }], continueCursor: '', isDone: true },
					),
				fail: () => fail?.(new Error('Access refused')),
			}
			slots.push(slot)
			const release = () => {}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	return { client, slots }
}
for (const operation of ['mark', 'entries', 'remove'] as const)
	test(`retry completes refused snapshot cleanup after ${operation} fails`, async () => {
		const base = createMemoryPersistence()
		let broken = false
		const persistence = {
			...base,
			async mark(...input: Parameters<typeof base.mark>) {
				if (broken && operation === 'mark') throw new Error('storage unavailable')
				return base.mark(...input)
			},
			async entries(...input: Parameters<typeof base.entries>) {
				if (broken && operation === 'entries') throw new Error('storage unavailable')
				return base.entries(...input)
			},
			async remove(...input: Parameters<typeof base.remove>) {
				if (broken && operation === 'remove') throw new Error('storage unavailable')
				return base.remove(...input)
			},
		}
		const net = network(),
			sync = createSync({ client: net.client, scope: 'A', persistence })
		const source = sync.list(ref)
		source.utils.retain()
		void source.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.send()
		await source.utils.awaitSync()
		broken = true
		net.slots.at(-1)!.fail()
		await expect(source.utils.awaitSync()).rejects.toThrow('storage unavailable')
		await expect(sync.retryInvalidations()).rejects.toThrow('storage unavailable')
		await expect(sync.close()).rejects.toThrow('storage unavailable')
		broken = false
		await sync.retryInvalidations()
		await sync.close()
		expect(await base.entries('A')).toEqual([])
		expect((await base.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(true)
		const cold = createSync({ client: network().client, scope: 'A', persistence })
		const restored = cold.list(ref)
		void restored.preload().catch(() => {})
		await turn()
		expect(restored.toArray).toEqual([])
		await cold.close()
	})
