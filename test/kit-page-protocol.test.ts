// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters -- Controlled native transport deliberately emits opaque validated page values. */
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
const query = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('pages:list')
function wire() {
	const watches = new Set<{
		args: DefaultFunctionArgs
		receive: (value: unknown) => void
		error: (cause: Error) => void
	}>()
	const client: KitClient = {
		onUpdate(_ref, args, receive, error) {
			// SAFETY: the transport only delivers the native page shape declared by this fixture.
			const watch = { args, receive: receive as (value: unknown) => void, error: error! }
			watches.add(watch)
			const release = () => {
				watches.delete(watch)
			}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	return {
		client,
		watches,
		find(cursor: string | null, endCursor?: string) {
			return [...watches].find((w) => {
				// SAFETY: only the pagination controller creates these watch args.
				const p = w.args.paginationOpts as { cursor: string | null; endCursor?: string }
				return p.cursor === cursor && p.endCursor === endCursor
			})!
		},
	}
}
function result(ids: string[], cursor: string, done = false, extra = {}) {
	return { page: ids.map((_id) => ({ _id })), continueCursor: cursor, isDone: done, ...extra }
}
for (const pageStatus of ['SplitRecommended', 'SplitRequired'])
	test(`${pageStatus}: both bounded children replace a split page together`, async () => {
		const net = wire(),
			c = kitCollection({ id: 'split', query, pageSize: 2, client: net.client, scope: 'public' })
		void c.preload()
		net.find(null).receive(result(['a', 'b'], 'b'))
		await c.utils.awaitSync()
		net.find(null).receive(result(['a', 'b'], 'b', false, { pageStatus, splitCursor: 'a' }))
		expect(net.watches.size).toBe(3)
		net.find(null, 'a').receive(result(['a'], 'a'))
		expect(c.toArray.map((r) => r._id)).toEqual(pageStatus === 'SplitRequired' ? [] : ['a', 'b'])
		net.find('a', 'b').receive(result(['b'], 'b'))
		await c.utils.awaitSync()
		expect(c.toArray.map((r) => r._id)).toEqual(['a', 'b'])
		expect(net.watches.size).toBe(2)
		await c.utils.close()
	})
test('InvalidCursor discards the old cursor subscriptions and starts at the first page without refusal', async () => {
	const net = wire(),
		c = kitCollection({ id: 'invalid', query, pageSize: 2, client: net.client, scope: 'public' })
	void c.preload()
	net.find(null).receive(result(['a', 'b'], 'b'))
	await c.utils.awaitSync()
	const more = c.loadMore()
	await Promise.resolve()
	await Promise.resolve()
	await expect.poll(() => net.watches.size).toBe(2)
	net.find(null, 'b').receive(result(['a', 'b'], 'b'))
	net.find('b').receive(result(['c', 'd'], 'd'))
	await more
	net.find('b').error(new Error('InvalidCursor: query changed'))
	expect(net.watches.size).toBe(1)
	expect(net.find(null)).toBeDefined()
	net.find(null).receive(result(['x'], 'x', true))
	await c.utils.awaitSync()
	expect(c.toArray.map((r) => r._id)).toEqual(['x'])
	expect(c.utils.getState().status).toBe('live')
	await c.utils.close()
})
test('page admission rejects beyond the configured snapshot budget without losing admitted rows', async () => {
	const net = wire(),
		c = kitCollection({
			id: 'budget',
			query,
			pageSize: 2,
			client: net.client,
			scope: 'public',
			retention: { maxEntryBytes: 280 },
		})
	void c.preload()
	net.find(null).receive(result(['a', 'b'], 'b'))
	await c.utils.awaitSync()
	const more = c.loadMore()
	await expect.poll(() => net.watches.size).toBe(2)
	net.find(null, 'b').receive(result(['a', 'b'], 'b'))
	net.find('b').receive(result(['c'.repeat(200)], 'c'))
	await expect(more).rejects.toThrow('retention.maxEntryBytes')
	expect(c.toArray.map((r) => r._id)).toEqual(['a', 'b'])
	await c.utils.close()
})
