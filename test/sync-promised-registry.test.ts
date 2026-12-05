// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { IDBFactory } from 'fake-indexeddb'
import { makeFunctionReference } from 'convex/server'
import {
	createKit,
	memoryAdapter,
	openedScopeRegistry,
	ScopeRetiredError,
	type KitClient,
	type SyncPersistence,
} from '../src/sync'
import { indexedDbAdapter } from '../src/sync/browser'
import { bindScopePersistence } from '../src/sync/opened-scopes'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('registry:rows')
const client: KitClient = {
	onUpdate() {
		const stop = () => {}
		return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
	},
}

test('registry and kit declarations need no top-level await and leave IndexedDB lazy', async () => {
	const factory = new IDBFactory()
	const open = vi.spyOn(factory, 'open')
	const raw = indexedDbAdapter({ indexedDB: factory, name: crypto.randomUUID() })
	const registry = openedScopeRegistry({ adapter: raw, deployment: 'test' })
	const kit = createKit({ adapter: registry.adapter, scope: 'A', client })
	const rows = kit.collection({ id: 'rows', query })
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(open).not.toHaveBeenCalled()
	try {
		await rows.utils.flushWrites()
		expect(open).toHaveBeenCalledTimes(1)
		expect(await registry.scopes()).toEqual(['A'])
		expect((await registry.adapter).durability).toBe('persistent')
		expect((await registry.adapter).reopen).toBeDefined()
	} finally {
		await kit.close()
		registry.close()
		await (await raw).close()
	}
})

test('unused pending registry kit closes without opening IndexedDB', async () => {
	const factory = new IDBFactory()
	const open = vi.spyOn(factory, 'open')
	const registry = openedScopeRegistry({
		adapter: indexedDbAdapter({ indexedDB: factory }),
		deployment: 'test',
	})
	const kit = createKit({ adapter: registry.adapter, scope: null, client })
	kit.collection({ id: 'rows', query })
	await kit.close()
	registry.close()
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(open).not.toHaveBeenCalled()
})

// The fence is the epoch-bound wrapper; per-adapter epochs are covered in sync-scope-epoch.
test.each(['memory'] as const)(
	'%s promised registries retain atomic retirement fences after purge and reactivation',
	async (kind) => {
		const fixture = await testStorage(kind)
		const raw = fixture.store
		// Suppress notification delivery: durable epoch comparisons must still reject old effects.
		const channel = {
			publish() {},
			subscribe() {
				return () => {}
			},
		}
		const one = openedScopeRegistry({ adapter: Promise.resolve(raw), deployment: 'test', channel })
		const two = openedScopeRegistry({ adapter: Promise.resolve(raw), deployment: 'test', channel })
		try {
			await one.activate('A')
			const old = bindScopePersistence(await one.adapter, 'A')
			await old.write('A', 'old', 'OLD')
			await old.outbox!('A', (state) => {
				state.engine = { clientId: 'old', next: 1 }
			})
			expect(await two.purgeOtherScopes({ keep: 'B' })).toEqual({ purged: ['A'], superseded: [] })
			await two.activate('A')
			const fresh = await two.adapter
			await fresh.write('A', 'new', 'NEW')
			const marker = (await fresh.mark('A', 'protected'))![0]!
			for (const effect of [
				() => old.write('A', 'late', 'OLD'),
				() => old.remove('A', 'new'),
				() => old.purge('A'),
				() => old.mark('A', null),
				() => old.unmark('A', 'protected', marker.generation),
				() => old.read('A', 'new'),
				() => old.entries('A'),
				() => old.pending('A'),
				() => old.markerVersions('A'),
				() =>
					old.outbox!('A', (state) => {
						state.entries = []
					}),
				() =>
					old.handoff!('A', () => {
						throw new Error('must not invoke')
					}),
			])
				await expect(effect()).rejects.toBeInstanceOf(ScopeRetiredError)
			expect(await raw.read('A', 'old')).toBeUndefined()
			expect(await raw.read('A', 'new')).toBe('NEW')
			expect(await raw.pending('A')).toEqual(['protected'])
		} finally {
			one.close()
			two.close()
			await fixture.cleanup()
		}
	},
)

test('a then-only adapter initializes once and shares activation with the exposed adapter', async () => {
	const raw = memoryAdapter()
	const consume = vi.fn()
	const input: PromiseLike<SyncPersistence> = {
		// oxlint-disable-next-line unicorn/no-thenable -- Exercise the public PromiseLike input with no catch/finally members.
		then(resolve, reject) {
			consume()
			return Promise.resolve(raw).then(resolve, reject)
		},
	}
	const registry = openedScopeRegistry({ adapter: input, deployment: 'test' })
	expect(consume).not.toHaveBeenCalled()
	try {
		await Promise.all([registry.activate('A'), registry.scopes(), registry.adapter])
		const old = bindScopePersistence(await registry.adapter, 'A')
		await old.write('A', 'old', 'OLD')
		await registry.purgeOtherScopes({ keep: 'B' })
		await registry.activate('A')
		await expect(old.write('A', 'late', 'OLD')).rejects.toBeInstanceOf(ScopeRetiredError)
		await (await registry.adapter).write('A', 'fresh', 'NEW')
		expect(await raw.read('A', 'fresh')).toBe('NEW')
		expect(consume).toHaveBeenCalledTimes(1)
	} finally {
		registry.close()
	}
})

test('promised adapter failure is observed unused and preserved on explicit use', async () => {
	const failure = new Error('registry storage unavailable')
	const registry = openedScopeRegistry({ adapter: Promise.reject(failure), deployment: 'test' })
	await new Promise((resolve) => setTimeout(resolve, 0))
	await expect(registry.scopes()).rejects.toBe(failure)
	await expect(registry.adapter).rejects.toBe(failure)
	registry.close()
})
