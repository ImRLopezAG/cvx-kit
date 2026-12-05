// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { refusalIdentity } from '../src/sync/refusal'
import { nativeClient } from './fixture-sync/native-client'

type Row = { _id: string }
const query = makeFunctionReference<'query', {}, Row[]>('restart:rows')
const otherQuery = makeFunctionReference<'query', {}, Row[]>('restart:other')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('restart:pages')
const mutation = makeFunctionReference<'mutation', {}, null>('restart:write')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20))
const page = (id: string, last: boolean) => ({
	page: [{ _id: id }],
	continueCursor: last ? '' : 'middle',
	isDone: last,
})

// Peer restart drives both SDKs through the same base-client restart; each case runs on one SDK,
// alternating so both stay covered.
const other = (sdk: 'simple' | 'react') => (sdk === 'simple' ? 'react' : 'simple')
for (const sdk of ['simple'] as const) {
	test(`${sdk}: peer restart fences two retained pages until both own answers arrive`, async () => {
		const net = nativeClient(sdk),
			channel = createMemoryInvalidationChannel(),
			adapter = memoryAdapter()
		const kit = createKit({ client: net.client, adapter, channel, scope: 'A', auth: false })
		const rows = kit.collection({ id: 'rows', query: pages, pageSize: 1 })
		const identity = refusalIdentity('A', 'restart:pages', {})
		const frames: string[][] = []
		const off = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
		try {
			const ready = rows.preload()
			net.open()
			net.transition(net.adds()[0]!.queryId, 'success', page('old-first', false))
			await ready
			const more = rows.loadMore()
			await expect.poll(() => net.adds().length).toBe(3)
			const first = net.adds().findLast((add) => add.args[0]?.paginationOpts?.cursor === null)!
			const second = net.adds().find((add) => add.args[0]?.paginationOpts?.cursor === 'middle')!
			net.transition(first.queryId, 'success', page('old-first', false))
			net.transition(second.queryId, 'success', page('old-second', true))
			await more
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['old-first', 'old-second'])
			channel.publish({ scope: 'A', origin: 'peer', kind: 'invalidate', identity })
			await tick()
			frames.length = 0
			channel.publish({ scope: 'A', origin: 'peer', kind: 'recover', identity })
			await tick()
			await net.reconnect()
			net.transition(first.queryId, 'success', page('new-first', false))
			await tick()
			expect(rows.toArray).toEqual([])
			expect(frames.every((frame) => frame.length === 0)).toBe(true)
			expect(await adapter.pending('A')).toContain(identity)
			net.transition(second.queryId, 'success', page('new-second', true))
			await expect
				.poll(() => rows.toArray.map((row) => row._id))
				.toEqual(['new-first', 'new-second'])
			await rows.utils.awaitSync()
			expect(
				frames.every((frame) => frame.length === 0 || frame.join() === 'new-first,new-second'),
			).toBe(true)
		} finally {
			off.unsubscribe()
			await Promise.all([kit.close(), net.client.close()])
		}
	})

	for (const viewer of ['anonymous', 'different'] as const)
		test(`${viewer === 'anonymous' ? other(sdk) : sdk}: ${viewer} viewer during restart cannot display the old viewer`, async () => {
			const net = nativeClient(viewer === 'anonymous' ? other(sdk) : sdk),
				channel = createMemoryInvalidationChannel()
			const kit = createKit({ client: net.client, adapter: memoryAdapter(), channel, scope: 'A' })
			const rows = kit.collection({ id: 'rows', query })
			const identity = refusalIdentity('A', 'restart:rows', {})
			const frames: string[][] = []
			const off = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
			try {
				const ready = rows.preload()
				net.client.setAuth(async () => 'viewer-A')
				await tick()
				net.open()
				net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'private-A' }])
				await ready
				await rows.utils.awaitSync()
				frames.length = 0
				channel.publish({ scope: 'A', origin: 'peer', kind: 'invalidate', identity })
				await tick()
				channel.publish({ scope: 'A', origin: 'peer', kind: 'recover', identity })
				await tick()
				if (viewer === 'anonymous') {
					if ('clearAuth' in net.client) net.client.clearAuth()
					else net.client.setAuth(async () => null)
				} else net.client.setAuth(async () => 'viewer-B')
				await kit.setScope(viewer === 'anonymous' ? null : 'B')
				await tick()
				await net.reconnect()
				expect(rows.toArray).toEqual([])
				if (viewer === 'different') {
					await expect.poll(() => net.adds().length).toBeGreaterThan(0)
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'private-B' }])
					await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['private-B'])
				} else {
					await tick()
					expect(rows.toArray).toEqual([])
				}
				expect(frames.every((frame) => !frame.includes('private-A'))).toBe(true)
			} finally {
				off.unsubscribe()
				await Promise.all([kit.close(), net.client.close()])
			}
		})

	test(`${other(sdk)}: two refused queries coalesce all peer recovery requests`, async () => {
		const net = nativeClient(other(sdk)),
			channel = createMemoryInvalidationChannel()
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			channel,
			scope: 'A',
			auth: false,
		})
		const a = kit.collection({ id: 'a', query }),
			b = kit.collection({ id: 'b', query: otherQuery })
		const identities = ['restart:rows', 'restart:other'].map((name) =>
			refusalIdentity('A', name, {}),
		)
		try {
			const ready = Promise.all([a.preload(), b.preload()])
			net.open()
			for (const add of net.adds()) net.transition(add.queryId, 'success', [{ _id: 'old' }])
			await ready
			await Promise.all([a.utils.awaitSync(), b.utils.awaitSync()])
			for (const identity of identities)
				channel.publish({ scope: 'A', origin: 'peer', kind: 'invalidate', identity })
			await tick()
			channel.publish({ scope: 'A', origin: 'peer-1', kind: 'recover', identity: identities[0]! })
			await tick()
			await net.reconnect()
			for (let i = 0; i < 4; i++) {
				channel.publish({
					scope: 'A',
					origin: 'peer-' + i,
					kind: 'recover',
					identity: identities[i % 2]!,
				})
				await tick()
				expect.soft(net.client.connectionState().isWebSocketConnected).toBe(true)
				expect.soft(net.connections()).toBe(2)
				if (!net.client.connectionState().isWebSocketConnected) await net.reconnect()
			}
			expect(net.connections()).toBe(2)
			expect(net.client.connectionState().isWebSocketConnected).toBe(true)
			expect(a.toArray).toEqual([])
			expect(b.toArray).toEqual([])
			for (const add of net.adds()) net.transition(add.queryId, 'success', [{ _id: 'own' }])
			await Promise.all([a.utils.awaitSync(), b.utils.awaitSync()])
			for (const identity of identities)
				channel.publish({ scope: 'A', origin: 'late-peer', kind: 'recover', identity })
			await tick()
			expect(net.connections()).toBe(2)
		} finally {
			await Promise.all([kit.close(), net.client.close()])
		}
	})

	test(`${sdk}: repeated own failures and successful peers do not loop restarts`, async () => {
		const net = nativeClient(sdk),
			channel = createMemoryInvalidationChannel()
		const adapter = memoryAdapter(),
			kit = createKit({ client: net.client, adapter, channel, scope: 'A', auth: false })
		const rows = kit.collection({ id: 'rows', query }),
			identity = refusalIdentity('A', 'restart:rows', {})
		try {
			const ready = rows.preload()
			net.open()
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'old' }])
			await ready
			await rows.utils.awaitSync()
			channel.publish({ scope: 'A', origin: 'peer', kind: 'invalidate', identity })
			await tick()
			channel.publish({ scope: 'A', origin: 'peer', kind: 'recover', identity })
			await tick()
			await net.reconnect()
			for (let i = 0; i < 4; i++) {
				net.transition(net.adds()[0]!.queryId, 'failure')
				await tick()
				channel.publish({ scope: 'A', origin: 'recovered-peer-' + i, kind: 'recover', identity })
				await tick()
				expect.soft(net.client.connectionState().isWebSocketConnected).toBe(true)
				expect.soft(net.connections()).toBe(2)
				if (!net.client.connectionState().isWebSocketConnected) await net.reconnect()
				expect(rows.toArray).toEqual([])
				expect(rows.utils.getState().status).toBe('error')
			}
			expect(await adapter.pending('A')).toContain(identity)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'own' }])
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['own'])
		} finally {
			await Promise.all([kit.close(), net.client.close()])
		}
	})

	test(`${other(sdk)}: queued kit write and native in-flight mutation retain request IDs across peer restart`, async () => {
		const net = nativeClient(other(sdk)),
			channel = createMemoryInvalidationChannel()
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			channel,
			scope: 'A',
			auth: false,
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		try {
			const ready = rows.preload()
			net.open()
			net.transition(net.adds()[0]!.queryId, 'success', [])
			await ready
			await rows.utils.awaitSync()
			const inFlight = rows.mutations.write({})
			await inFlight.stored
			await expect.poll(() => net.mutations().length).toBe(1)
			const native = net.client.mutation(mutation, {})
			await expect.poll(() => net.mutations().length).toBe(2)
			const queued = rows.mutations.write({})
			await queued.stored
			expect(net.mutations()).toHaveLength(2)
			const initial = net.mutations()
			// Model the server's request-ID deduplication with replies held across the disconnect.
			const applications = new Map(initial.map((message) => [message.requestId, 1]))
			const identity = refusalIdentity('A', 'restart:rows', {})
			channel.publish({ scope: 'A', origin: 'peer', kind: 'invalidate', identity })
			await tick()
			channel.publish({ scope: 'A', origin: 'peer', kind: 'recover', identity })
			await tick()
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			await net.reconnect()
			await tick()
			const replay = net.mutations()
			expect(replay.map((message) => message.requestId).sort()).toEqual(
				initial.map((message) => message.requestId).sort(),
			)
			for (const message of replay) {
				if (!applications.has(message.requestId)) applications.set(message.requestId, 1)
				net.resolveMutation(message.requestId)
			}
			net.transition(net.adds()[0]!.queryId, 'success', [])
			await expect(native).resolves.toBe(null)
			await expect(inFlight).resolves.toBe(null)
			await expect.poll(() => net.mutations().length).toBe(3)
			const sent = net.mutations().at(-1)!
			expect(applications.has(sent.requestId)).toBe(false)
			applications.set(sent.requestId, 1)
			net.resolveMutation(sent.requestId)
			net.transition(net.adds()[0]!.queryId, 'success', [])
			await expect(queued).resolves.toBe(null)
			expect([...applications.values()]).toEqual([1, 1, 1])
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			expect(net.mutations()).toHaveLength(3)
			await rows.utils.flushWrites()
			expect(rows.utils.getWriteState().pendingCount).toBe(0)
		} finally {
			await Promise.all([kit.close(), net.client.close()])
		}
	})
}

for (const sdk of ['simple'] as const)
	test(`${sdk}: released refusal attempts do not survive the last owner`, async () => {
		const net = nativeClient(sdk)
		const keeper =
			'onUpdate' in net.client
				? net.client.onUpdate(query, {}, () => {})
				: net.client.watchQuery(query, {}).onUpdate(() => {})
		net.open()
		try {
			const { clientBoundary, refusalRecovery } = await import('../src/sync/client')
			const client = clientBoundary(net.client)
			for (let i = 0; i < 50; i++) {
				const first = refusalRecovery(client, 'released:' + i)
				const second = refusalRecovery(client, 'released:' + i)
				first.refuse()
				expect(first.request()).toBe(true)
				first.release()
				expect(second.request()).toBe(false)
				second.release()
				const reopened = refusalRecovery(client, 'released:' + i)
				reopened.refuse()
				expect(reopened.request()).toBe(true)
				reopened.release()
			}
		} finally {
			keeper()
			await net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk}: public collection reuse and rejected conflicts release refusal ownership`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		const { kitCollection } = await import('../src/sync/collection')
		const { clientBoundary, refusalRecovery } = await import('../src/sync/client')
		const options = { client: net.client, adapter, scope: 'A', auth: false, id: 'reuse', query }
		const rows = kitCollection(options)
		try {
			expect(kitCollection(options)).toBe(rows)
			expect(() => kitCollection({ ...options, mutations: { write: mutation } })).toThrow(
				'different query arguments',
			)
			const ready = rows.preload()
			net.open()
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'old' }])
			await ready
			const identity = refusalIdentity('A', 'restart:rows', {})
			const attempt = refusalRecovery(clientBoundary(net.client, false), identity)
			attempt.refuse()
			expect(attempt.request()).toBe(true)
			attempt.release()
			await rows.utils.close()
			const reopened = kitCollection(options)
			const next = refusalRecovery(clientBoundary(net.client, false), identity)
			next.refuse()
			expect(next.request()).toBe(true)
			next.release()
			await reopened.utils.close()
		} finally {
			await Promise.all([rows.utils.close(), net.client.close()])
		}
	})
