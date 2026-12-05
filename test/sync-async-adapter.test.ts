// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { IDBFactory } from 'fake-indexeddb'
import { indexedDbAdapter } from '../src/sync/browser'
import { createKit, memoryAdapter, type KitClient, type SyncPersistence } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { openedScopeRegistry } from '../src/sync/opened-scopes'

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

test('a one-shot early retirement subscription failure is reported even if engine subscription succeeds', async () => {
	const raw = memoryAdapter()
	const failure = new Error('early channel storage failure')
	let subscriptions = 0
	const channel = {
		publish() {},
		subscribe() {
			if (++subscriptions === 1) throw failure
			return () => {}
		},
	}
	const kit = createKit({
		client: client(),
		scope: 'viewer',
		adapter: Promise.resolve(raw),
		channel,
	})
	const onError = vi.fn()
	const off = kit.subscribeScopeErrors(onError)
	const rows = kit.collection({ id: 'rows', query })
	try {
		void rows.preload().catch(() => {})
		await expect.poll(() => subscriptions > 1 && onError.mock.calls.length > 0).toBe(true)
		expect(onError).toHaveBeenCalledWith(failure)
		expect(failure).toMatchObject({ code: 'CHANNEL_SUBSCRIBE_FAILED' })
	} finally {
		off()
		await kit.close()
	}
})

test('kit close reports and rejects a declared collection cleanup failure', async () => {
	const failure = new Error('collection cleanup observer failed')
	const kit = createKit({ client: client(), scope: 'viewer' })
	const rows = kit.collection({ id: 'rows', query })
	const onError = vi.fn()
	kit.subscribeScopeErrors(onError)
	vi.spyOn(rows, 'cleanup').mockRejectedValue(failure)
	await expect(kit.close()).rejects.toBe(failure)
	expect(onError).toHaveBeenCalledWith(failure)
	expect(failure).toMatchObject({ code: 'COLLECTION_CLEANUP_FAILED' })
})

test('a promised registry close rejects its channel unsubscribe failure', async () => {
	const failure = new Error('registry unsubscribe failed')
	const registry = openedScopeRegistry({
		adapter: Promise.resolve(memoryAdapter()),
		deployment: 'test',
		channel: {
			publish() {},
			subscribe: () => () => {
				throw failure
			},
		},
	})
	await registry.scopes()
	await expect(registry.close()).rejects.toBe(failure)
	expect(failure).toMatchObject({ code: 'CHANNEL_UNSUBSCRIBE_FAILED' })
})

test('registry close during adapter opening releases its channel once', async () => {
	let resolve!: (adapter: SyncPersistence) => void
	const adapter = new Promise<SyncPersistence>((yes) => {
		resolve = yes
	})
	const unsubscribe = vi.fn()
	const registry = openedScopeRegistry({
		adapter,
		deployment: 'test',
		channel: { publish() {}, subscribe: () => unsubscribe },
	})
	const opening = registry.scopes()
	const closing = registry.close()
	resolve(memoryAdapter())
	await Promise.all([opening, closing])
	expect(unsubscribe).toHaveBeenCalledTimes(1)
})

test('a one-shot early marker read failure reaches scope error subscribers', async () => {
	const raw = memoryAdapter()
	const failure = new Error('early marker read failed')
	const pending = vi.fn(raw.pending).mockRejectedValueOnce(failure)
	const kit = createKit({
		client: Object.assign(client(), { close: async () => {} }),
		scope: 'viewer',
		adapter: { ...raw, pending },
	})
	const onError = vi.fn()
	kit.subscribeScopeErrors(onError)
	const rows = kit.collection({ id: 'rows', query })
	try {
		void rows.preload().catch(() => {})
		await expect.poll(() => onError.mock.calls.length).toBeGreaterThan(0)
		expect(pending).toHaveBeenCalled()
		expect(onError).toHaveBeenCalledWith(failure)
		expect(failure).toMatchObject({ code: 'PERSISTENCE_FAILED' })
	} finally {
		await kit.close().catch(() => {})
	}
})

test.each([false, true])(
	'failed early retirement attachment releases its acquired primary subscription once (rollback throws: %s)',
	async (rollbackThrows) => {
		const raw = memoryAdapter()
		const failure = new Error('early retirement attachment failed')
		const cleanup = new Error('early primary rollback failed')
		const primaryOff = vi.fn(() => {
			if (rollbackThrows) throw cleanup
		})
		let retirements = 0
		const kit = createKit({
			client: client(),
			scope: 'viewer',
			adapter: Promise.resolve({
				...raw,
				channel: {
					publish() {},
					subscribe() {
						if (++retirements === 1) throw failure
						return () => {}
					},
				},
			}),
			channel: { publish() {}, subscribe: () => primaryOff },
		})
		const onError = vi.fn()
		kit.subscribeScopeErrors(onError)
		const rows = kit.collection({ id: 'rows', query })
		try {
			void rows.preload().catch(() => {})
			await expect.poll(() => onError.mock.calls.length).toBeGreaterThan(0)
			expect(primaryOff).toHaveBeenCalledTimes(1)
			if (rollbackThrows) {
				const reported = onError.mock.calls
					.map(([error]) => error)
					.find((error) => error instanceof AggregateError)
				expect(reported).toMatchObject({
					code: 'CHANNEL_SUBSCRIBE_FAILED',
					errors: [failure, cleanup],
					cause: failure,
				})
			} else {
				expect(onError).toHaveBeenCalledWith(failure)
				expect(failure).toMatchObject({ code: 'CHANNEL_SUBSCRIBE_FAILED' })
			}
		} finally {
			await kit.close().catch(() => {})
		}
	},
)
