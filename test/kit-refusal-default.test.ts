// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { ConvexError } from 'convex/values'
import { kitCollection, type KitClient } from '../src/sync'
import { KitError } from '../src/errors'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('rows:list')
function network() {
	let receive!: (rows: { _id: string; name: string }[]) => void, fail!: (e: Error) => void
	const client: KitClient = {
		onUpdate(_ref, _args, yes, no) {
			receive = yes
			fail = no!
			return () => {}
		},
	}
	return {
		client,
		rows: () => receive([{ _id: 'one', name: 'private' }]),
		fail: (e: Error) => fail(e),
	}
}
const failures = [
	...[
		'UNAUTHENTICATED',
		'FORBIDDEN',
		'UNAUTHORIZED',
		'NOT_FOUND',
		'INVALID_REQUEST_BOUNDARY',
		'VALIDATION',
		'AMBIGUOUS_RELATION',
		'FIELD_GROUP_DENIED',
		'QUERY_FANOUT',
		'SEARCH_TEXT_REQUIRED',
		'SEARCH_END_CURSOR_UNSUPPORTED',
		'SEARCH_ORDER_UNSUPPORTED',
		'SEARCH_RELATION_UNSUPPORTED',
		'SEARCH_OPTIONS_UNSUPPORTED',
		'SEARCH_PROTOCOL_UNSUPPORTED',
		'INVALID_ARGUMENTS',
	].map((code) => new KitError({ code })),
	new ConvexError({ arbitrary: [1, 'anything'] }),
	new Error('ordinary server failure'),
]
for (const kind of storageKinds)
	test(`${kind}: every server query refusal fences saved rows and leaves queued writes intact`, async () => {
		const storage = await testStorage(kind)
		try {
			for (const [n, failure] of failures.entries()) {
				const scope = `refusal-${n}`,
					net = network()
				const c = kitCollection({
					id: 'rows',
					scope,
					query,
					client: net.client,
					adapter: storage.store,
				})
				void c.preload()
				net.rows()
				await c.utils.awaitSync()
				await c.utils.close()
				await storage.store.outbox!(scope, (s) => {
					s.entries.push({
						id: 'queued',
						name: 'ordinary:command',
						args: '{}',
						createdAt: 1,
						fingerprint: 'unregistered',
					})
				})
				const refused = network(),
					warm = kitCollection({
						id: 'rows',
						scope,
						query,
						client: refused.client,
						adapter: storage.store,
					})
				await warm.preload()
				expect(warm.toArray).toHaveLength(1)
				refused.fail(failure)
				await expect.poll(() => warm.toArray.length).toBe(0)
				await warm.utils.close()
				expect((await storage.store.outbox!(scope, (s) => s.entries)).length).toBe(1)
				const offline = kitCollection({
					id: 'rows',
					scope,
					query,
					client: network().client,
					adapter: storage.store,
				})
				void offline.preload()
				await new Promise((r) => setImmediate(r))
				expect(offline.toArray).toEqual([])
				await offline.utils.close()
			}
		} finally {
			await storage.cleanup()
		}
	})
for (const kind of storageKinds)
	test(`${kind}: only transport failure keeps historical rows stale; host override is explicit`, async () => {
		const storage = await testStorage(kind)
		try {
			for (const mode of ['transport', 'override'] as const) {
				const net = network(),
					c = kitCollection({
						id: mode,
						scope: mode,
						query,
						client: net.client,
						adapter: storage.store,
						...(mode === 'override' ? { isRefusal: () => false } : {}),
					})
				void c.preload()
				net.rows()
				await c.utils.awaitSync()
				net.fail(
					mode === 'transport'
						? Object.assign(new Error('network unavailable'), { name: 'NetworkError' })
						: new KitError({ code: 'UNAUTHENTICATED' }),
				)
				expect(c.toArray).toHaveLength(1)
				expect(c.utils.getState().status).toBe('stale')
				await c.utils.close()
			}
		} finally {
			await storage.cleanup()
		}
	})
for (const kind of storageKinds)
	test(`${kind}: UNAUTHENTICATED mutation rejects itself and holds later commands`, async () => {
		const storage = await testStorage(kind),
			net = network()
		let calls = 0
		const client: KitClient = {
			...net.client,
			mutation: async () => {
				calls++
				throw new ConvexError({ code: 'UNAUTHENTICATED' })
			},
		}
		const mutation = makeFunctionReference<'mutation', {}, null>('rows:write')
		const c = kitCollection({
			id: 'rows',
			scope: 'mutation-auth',
			client,
			query,
			adapter: storage.store,
			mutations: { write: mutation },
		})
		try {
			void c.preload()
			net.rows()
			await c.utils.awaitSync()
			const first = c.mutations.write(),
				second = c.mutations.write()
			void second.catch(() => {})
			await expect(first).rejects.toThrow()
			await expect.poll(() => c.utils.getWriteState().held).toBe(true)
			expect(calls).toBe(1)
			expect(c.utils.getWriteState().failed).toHaveLength(1)
			expect((await storage.store.outbox!('mutation-auth', (s) => s.entries)).length).toBe(1)
		} finally {
			await c.utils.close()
			await storage.cleanup()
		}
	})
