// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { IDBFactory } from 'fake-indexeddb'
import { indexedDbAdapter } from '../src/sync/browser'
import { createKit, memoryAdapter, type KitClient, type SyncPersistence } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:async')
const key = JSON.stringify([1, 'viewer', 'collection', 'rows:async', 'rows', null, '', '{}', true])
function client(): KitClient {
	return {
		onUpdate() {
			const stop = () => {}
			return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
		},
	}
}
function observedStore() {
	const raw = memoryAdapter()
	const channel = createMemoryInvalidationChannel()
	const adapter = {
		...raw,
		channel: { publish: vi.fn(channel.publish), subscribe: vi.fn(channel.subscribe) },
		scopeEpoch: vi.fn(async () => 7),
		pending: vi.fn(raw.pending),
		markerVersions: vi.fn(raw.markerVersions),
		read: vi.fn(raw.read),
	}
	vi.spyOn(adapter, 'outbox')
	return { raw, adapter, channel }
}

test('declaration and unused close leave supplied storage and channel untouched', async () => {
	const { adapter } = observedStore()
	const kit = createKit({ client: client(), scope: 'viewer', adapter })
	kit.collection({ id: 'rows', query })
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(adapter.pending).not.toHaveBeenCalled()
	expect(adapter.markerVersions).not.toHaveBeenCalled()
	expect(adapter.outbox).not.toHaveBeenCalled()
	expect(adapter.scopeEpoch).not.toHaveBeenCalled()
	expect(adapter.channel.subscribe).not.toHaveBeenCalled()
	await kit.close()
	expect(adapter.pending).not.toHaveBeenCalled()
	expect(adapter.outbox).not.toHaveBeenCalled()
})

test('a promised adapter restores saved rows and keeps its outbox and epoch channel', async () => {
	const { raw, adapter, channel } = observedStore()
	await raw.write('viewer', key, JSON.stringify([{ _id: 'saved' }]))
	let resolve!: (adapter: SyncPersistence) => void
	const pending = new Promise<SyncPersistence>((yes) => {
		resolve = yes
	})
	const kit = createKit({ client: client(), scope: 'viewer', adapter: pending })
	const rows = kit.collection({ id: 'rows', query })
	const loading = rows.preload()
	resolve(adapter)
	await loading
	expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
	expect(rows.utils.getState().status).toBe('historical')
	expect(adapter.outbox).toHaveBeenCalled()
	channel.publish({ kind: 'retire', identity: null, scope: 'viewer', origin: 'peer', epoch: 7 })
	await Promise.resolve()
	expect(rows.utils.getState().status).toBe('historical')
	channel.publish({ kind: 'retire', identity: null, scope: 'viewer', origin: 'peer', epoch: 8 })
	await expect.poll(() => rows.utils.getState().status).toBe('closed')
	await kit.close()
})

test('pending scope never consumes lazy storage or supplied channel', async () => {
	const { adapter } = observedStore()
	const factory = new IDBFactory()
	const open = vi.spyOn(factory, 'open')
	const lazy = indexedDbAdapter({ indexedDB: factory })
	const kit = createKit({ client: client(), scope: null, adapter: lazy, channel: adapter.channel })
	const rows = kit.collection({ id: 'rows', query })
	void rows.preload().catch(() => {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(open).not.toHaveBeenCalled()
	expect(adapter.channel.subscribe).not.toHaveBeenCalled()
	await kit.close()
})

test('rejected async storage surfaces the original failure without memory fallback', async () => {
	const failure = new Error('storage unavailable')
	const kit = createKit({ client: client(), scope: 'viewer', adapter: Promise.reject(failure) })
	const rows = kit.collection({ id: 'rows', query })
	void rows.preload().catch(() => {})
	await expect.poll(() => rows.utils.getState().persistenceError).toBe(failure)
	await expect(kit.close()).rejects.toBe(failure)
})

test('IndexedDB can be declared without top-level await and opens on explicit use', async () => {
	const factory = new IDBFactory()
	const open = vi.spyOn(factory, 'open')
	const adapter = indexedDbAdapter({ indexedDB: factory, name: crypto.randomUUID() })
	const kit = createKit({ client: client(), scope: 'viewer', adapter })
	kit.collection({ id: 'rows', query })
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(open).not.toHaveBeenCalled()
	const rows = kit.collection({ id: 'rows', query })
	try {
		await rows.utils.flushWrites()
		expect(open).toHaveBeenCalledTimes(1)
	} finally {
		await kit.close()
		await (await adapter).close()
	}
})

test('native rejected Promise is observed even before any collection is declared', async () => {
	const kit = createKit({
		client: client(),
		scope: 'viewer',
		adapter: Promise.reject(new Error('unopened')),
	})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await kit.close()
})
