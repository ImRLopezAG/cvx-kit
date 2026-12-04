// @vitest-environment jsdom
import { expect, test, vi } from 'vite-plus/test'
import { createLiveQueryCollection, eq } from '@tanstack/db'
import {
	makeFunctionReference,
	type FunctionReference,
	type DefaultFunctionArgs,
} from 'convex/server'
import { memoryAdapter, type SyncPersistence } from '../src/sync/persistence'
import type { SyncInvalidation } from '../src/sync/channel'
import { createKit, kitCollection } from '../src/sync/lazy'
import type { KitClient } from '../src/sync/collection'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('lazy:rows')
const mutation = makeFunctionReference<'mutation', {}, string>('lazy:write')
const client = (): KitClient => ({
	onUpdate: vi.fn((_ref, _args, receive) => {
		queueMicrotask(() => receive([{ _id: 'one' }]))
		const stop = () => {}
		return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
	}),
	// SAFETY: this fixture serves only the declared string-returning mutations below.
	mutation: vi.fn(async () => 'one') as KitClient['mutation'],
})

test('real synchronous shells support joins and hydrate the same collection', async () => {
	const kit = createKit({ client: client(), scope: 'lazy-join', auth: false })
	const a = kit.collection({ id: 'a', query })
	const b = kit.collection({ id: 'b', query })
	const utils = a.utils
	const awaitSync = utils.awaitSync
	const joined = createLiveQueryCollection((q) =>
		q.from({ a }).join({ b }, ({ a, b }) => eq(a._id, b._id)),
	)
	try {
		await joined.preload()
		await awaitSync()
		expect(a.utils).toBe(utils)
		expect(kit.collection({ id: 'a', query })).toBe(a)
		expect(joined.toArray).toHaveLength(1)
	} finally {
		await joined.cleanup()
		await kit.close()
	}
})

test('mutation aliases expose a durable receipt before the engine import resolves', async () => {
	const net = client()
	const kit = createKit({ client: net, scope: 'lazy-write', auth: false })
	const rows = kit.collection({ id: 'rows', query, mutations: { save: mutation } })
	const save = rows.mutations.save
	try {
		const reply = save({})
		expect(reply.stored).toBeInstanceOf(Promise)
		await reply.stored
		await expect(reply).resolves.toBe('one')
	} finally {
		await kit.close()
	}
})

test('duplicate declarations fail synchronously before loading', async () => {
	const kit = createKit({ client: client(), scope: 'lazy-ids', auth: false })
	const rows = kit.collection({ id: 'rows', query })
	expect(kit.collection({ id: 'rows', query })).toBe(rows)
	expect(() =>
		kit.collection({
			id: 'rows',
			query: makeFunctionReference<'query', {}, { _id: string }[]>('lazy:other'),
		}),
	).toThrow('different query arguments')
	await kit.close()
})

test('pre-engine mutation captures nested args and removes virtual fields synchronously', async () => {
	const write = makeFunctionReference<
		'mutation',
		{ nested: { value: string }; bytes: ArrayBuffer },
		string
	>('lazy:snapshot')
	let sent: unknown
	const net: KitClient = {
		...client(),
		// SAFETY: this fixture serves only the string-returning snapshot mutation.
		mutation: (async (_ref: FunctionReference<'mutation'>, args: DefaultFunctionArgs) => {
			sent = args
			return 'one'
		}) as KitClient['mutation'],
	}
	const kit = createKit({ client: net, scope: 'lazy-snapshot', auth: false })
	const rows = kit.collection({ id: 'snapshot', query, mutations: { save: write } })
	const bytes = new Uint8Array([7])
	const args = {
		nested: { value: 'original', $synced: true },
		bytes: bytes.buffer,
		$key: 'ignored',
	}
	try {
		const reply = rows.mutations.save(args)
		args.nested.value = 'changed'
		bytes[0] = 9
		await reply.stored
		await reply
		expect(sent).toEqual({ nested: { value: 'original' }, bytes: new Uint8Array([7]).buffer })
	} finally {
		await kit.close()
	}
})

test('leaving a prior scope before import cannot publish pending-viewer rows', async () => {
	const kit = createKit({ client: client(), scope: 'old-viewer', auth: false })
	const rows = kit.collection({ id: 'old-viewer', query })
	void rows.preload().catch(() => {})
	try {
		await kit.setScope(null)
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(rows.toArray).toEqual([])
		expect(kit.initialScope).toBeNull()
	} finally {
		await kit.close()
	}
})

test('close before import fences subscription continuation and pending receipts', async () => {
	let subscriptions = 0
	const net: KitClient = {
		...client(),
		onUpdate() {
			subscriptions++
			const stop = () => {
				subscriptions--
			}
			return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
		},
	}
	const kit = createKit({ client: net, scope: 'closed-before-import', auth: false })
	const rows = kit.collection({ id: 'closed-before-import', query, mutations: { save: mutation } })
	const pending = rows.mutations.save({})
	void rows.preload().catch(() => {})
	await kit.close()
	await expect(pending.stored).rejects.toThrow('closed')
	await expect(pending).rejects.toThrow('closed')
	expect(subscriptions).toBe(0)
	expect(rows.utils.getState().status).toBe('closed')
})

for (const method of ['close', 'release'] as const) {
	test(`standalone ${method} releases the early scope listener`, async () => {
		const listeners = new Set<(message: SyncInvalidation) => void>()
		const channel: SyncPersistence['channel'] = {
			publish() {},
			subscribe(receive) {
				listeners.add(receive)
				return () => {
					listeners.delete(receive)
				}
			},
		}
		const adapter: SyncPersistence = { ...memoryAdapter(), channel }
		const rows = kitCollection({
			client: client(),
			adapter,
			scope: 'standalone-cleanup',
			auth: false,
			id: 'standalone-cleanup',
			query,
		})
		await rows.utils.awaitSync()
		expect(listeners.size).toBeGreaterThan(0)
		await rows.utils[method]()
		expect(listeners.size).toBe(method === 'close' ? 0 : 1)
	})
}

test('standalone retirement before hydration fences the original pending mutation', async () => {
	const listeners = new Set<(message: SyncInvalidation) => void>()
	const channel: SyncPersistence['channel'] = {
		publish() {},
		subscribe(receive) {
			listeners.add(receive)
			return () => {
				listeners.delete(receive)
			}
		},
	}
	const adapter: SyncPersistence = { ...memoryAdapter(), channel }
	const net = client()
	const rows = kitCollection({
		client: net,
		adapter,
		scope: 'standalone-retire',
		auth: false,
		id: 'standalone-retire',
		query,
		mutations: { save: mutation },
	})
	const reply = rows.mutations.save({})
	void reply.catch(() => {})
	void reply.stored.catch(() => {})
	for (const receive of listeners)
		receive({
			scope: 'standalone-retire',
			origin: 'peer',
			kind: 'retire',
			identity: null,
			epoch: 10,
		})
	try {
		await expect(reply).rejects.toThrow('retired')
		await expect(reply.stored).rejects.toThrow('retired')
		expect(net.mutation).not.toHaveBeenCalled()
		expect(rows.utils.getState().status).toBe('closed')
	} finally {
		await rows.utils.close()
	}
})
