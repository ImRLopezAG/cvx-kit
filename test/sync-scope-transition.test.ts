// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import {
	openedScopeRegistry,
	bindScopePersistence,
	ScopeRetiredError,
} from '../src/sync/opened-scopes'
import { createKit, type KitClient } from '../src/sync'
import { makeFunctionReference } from 'convex/server'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { storageKinds } from './fixture-sync/stores'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { memoryAdapter } from '../src/sync/persistence'
import { nodeAdapter } from '../src/sync/node'
import { indexedDbAdapter } from '../src/sync/browser'
import { sqliteAdapter } from '../src/sync/sqlite'
import { sqliteShim } from './fixture-sync/sqlite-shim'

async function testStorage(kind: (typeof storageKinds)[number]) {
	const dir = await mkdtemp(join(tmpdir(), 'scope-transitions-'))
	const path = join(dir, 'scopes.db')
	const factory = new IDBFactory(),
		name = crypto.randomUUID()
	const handles: ReturnType<typeof sqliteShim>[] = []
	const stores: { close?(): Promise<void> }[] = []
	const memory = memoryAdapter()
	async function open() {
		if (kind === 'memory') return { ...memory }
		if (kind === 'expo') {
			const handle = sqliteShim(path)
			handles.push(handle)
			return sqliteAdapter(handle)
		}
		const store =
			kind === 'node' ? nodeAdapter(path) : await indexedDbAdapter({ indexedDB: factory, name })
		stores.push(store)
		return store
	}
	return {
		store: await open(),
		peer: await open(),
		async cleanup() {
			for (const store of stores) await store.close?.()
			for (const handle of handles) await handle.closeAsync()
			await rm(dir, { recursive: true, force: true })
		},
	}
}

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((yes) => {
		resolve = yes
	})
	return { promise, resolve }
}

// Every adapter's registry runs once; the ledger and promised-adapter options sit above the
// registry, so they run on memory only.
for (const [serverLedger, promised, kinds] of [
	[false, false, storageKinds],
	[true, false, ['memory']],
	[false, true, ['memory']],
	[true, true, ['memory']],
] as const)
	test.each(kinds)(
		`%s peer activation preserves live sessions; retirement notifies immediately (${serverLedger ? 'ledger' : 'fallback'}, ${promised ? 'promised' : 'resolved'})`,
		async (kind) => {
			const fixture = await testStorage(kind)
			const channel = createMemoryInvalidationChannel()
			const publish = vi.spyOn(channel, 'publish')
			const one = openedScopeRegistry({
				deployment: 'test',
				channel,
				adapter: promised ? Promise.resolve(fixture.store) : fixture.store,
			})
			const two = openedScopeRegistry({
				deployment: 'test',
				channel,
				adapter: promised ? Promise.resolve(fixture.peer) : fixture.peer,
			})
			const errors = vi.fn()
			const calls = vi.fn(async () => null)
			const client: KitClient = {
				onUpdate(_ref, _args, receive) {
					const timer = setTimeout(() => receive([{ _id: 'live' }]), 5)
					const stop = () => clearTimeout(timer)
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
				},
				// SAFETY: the fixture's sole mutation returns null.
				mutation: calls as NonNullable<KitClient['mutation']>,
			}
			await one.activate('viewer')
			const kit = createKit({ client, adapter: one.adapter, scope: 'viewer', serverLedger })
			const unsubscribe = kit.subscribeScopeErrors(errors)
			const rows = kit.collection({
				id: 'rows',
				query: makeFunctionReference<'query', {}, { _id: string }[]>('registry:rows'),
				mutations: { write: makeFunctionReference<'mutation', {}, null>('registry:write') },
			})
			try {
				await rows.preload()
				await rows.utils.awaitSync()
				const old = bindScopePersistence(await one.adapter, 'viewer')
				await old.write('viewer', 'saved', 'private')
				const epoch = await fixture.store.scopeRegistry!.epoch('viewer')
				await two.activate('viewer')
				await one.activate('viewer')
				expect(await fixture.store.scopeRegistry!.epoch('viewer')).toBe(epoch)
				expect(await old.read('viewer', 'saved')).toBe('private')
				expect(await (await two.adapter).read('viewer', 'saved')).toBe('private')
				expect(publish.mock.calls.some(([message]) => message.kind === 'retire')).toBe(false)
				expect(rows.utils.getState().status).toBe('live')
				expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
				await rows.mutations.write({})
				await rows.utils.awaitSync()
				await rows.utils.flushWrites()
				expect(calls).toHaveBeenCalledTimes(1)
				expect(errors).not.toHaveBeenCalled()
				await two.purgeOtherScopes({ keep: 'other' })
				// No subsequent storage access or attempted write is needed to discover retirement.
				expect(rows.utils.getState().status).toBe('closed')
				expect(rows.toArray).toEqual([])
				expect(errors).toHaveBeenCalledWith(expect.any(ScopeRetiredError))
				await two.activate('viewer')
				expect(await fixture.store.scopeRegistry!.epoch('viewer')).toBeGreaterThan(epoch)
				await expect(old.write('viewer', 'late', 'private')).rejects.toBeInstanceOf(
					ScopeRetiredError,
				)
				await (await two.adapter).write('viewer', 'fresh', 'safe')
				const fresh = bindScopePersistence(await two.adapter, 'viewer')
				const freshEpoch = await fixture.store.scopeRegistry!.epoch('viewer')
				await one.activate('viewer')
				expect(await fixture.store.scopeRegistry!.epoch('viewer')).toBe(freshEpoch)
				expect(await fresh.read('viewer', 'fresh')).toBe('safe')
			} finally {
				unsubscribe()
				await kit.close()
				one.close()
				two.close()
				await fixture.cleanup()
			}
		},
	)

// purgeOtherScopes retires through scopeRegistry.transition on every adapter, so the former
// marker and deletion rows both paused the atomic transition; one row covers it.
test.each(storageKinds)(
	'%s older retirement paused before its commit cannot erase fresh work',
	async (kind) => {
		const fixture = await testStorage(kind)
		const raw = fixture.store
		const channel = createMemoryInvalidationChannel()
		const reached = deferred(),
			release = deferred()
		const pause = async () => {
			reached.resolve()
			await release.promise
		}
		const sender = openedScopeRegistry({
			deployment: 'test',
			channel,
			adapter: {
				...raw,
				// Legacy split transitions expose these two unsafe await boundaries.
				async mark(...args) {
					await pause()
					return raw.mark(...args)
				},
				async purge(...args) {
					await pause()
					return raw.purge(...args)
				},
				scopeRegistry: {
					...raw.scopeRegistry!,
					// Atomic drivers have no intermediate observable marker/deletion boundary.
					// Delay their whole commit instead; its captured epoch must fence stale work.
					async transition(...args) {
						await pause()
						return raw.scopeRegistry!.transition(...args)
					},
				},
			},
		})
		let current: ReturnType<typeof openedScopeRegistry> | undefined
		let retiring: ReturnType<typeof sender.purgeOtherScopes> | undefined
		try {
			await sender.adapter.write('viewer', 'old', 'old row')
			retiring = sender.purgeOtherScopes({ keep: 'other' })
			await reached.promise
			current = openedScopeRegistry({ deployment: 'test', channel, adapter: fixture.peer })
			// A genuinely retired/reactivated lifetime supersedes the delayed cleanup.
			await fixture.peer.scopeRegistry!.transition('viewer', 'retire')
			await current.activate('viewer')
			expect(await current.adapter.write('viewer', 'fresh', 'new row')).toMatchObject({
				admitted: true,
			})
			await current.adapter.outbox!('viewer', (state) => {
				state.entries.push({
					id: 'fresh',
					name: 'write',
					args: '{}',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			release.resolve()
			expect(await retiring).toEqual({ purged: [], superseded: ['viewer'] })
			expect(await raw.read('viewer', 'fresh')).toBe('new row')
			expect(
				await raw.outbox!('viewer', (state) => ({
					ids: state.entries.map((e) => e.id),
					held: state.held,
				})),
			).toEqual({ ids: ['fresh'], held: false })
			await expect(current.adapter.write('viewer', 'next', 'safe')).resolves.toMatchObject({
				admitted: true,
			})
		} finally {
			release.resolve()
			await retiring
			current?.close()
			sender.close()
			await fixture.cleanup()
		}
	},
)

test.each(storageKinds)(
	'%s atomic transition rejects a stale retirement epoch and preserves unrelated scopes',
	async (kind) => {
		const fixture = await testStorage(kind)
		try {
			const raw = fixture.store,
				registry = raw.scopeRegistry!
			await raw.write('other', 'row', 'other')
			await raw.write('viewer', 'old', 'private')
			const previous = await registry.epoch('viewer')
			await registry.transition('viewer', 'retire', previous)
			const active = await registry.transition('viewer', 'activate')
			await raw.write('viewer', 'fresh', 'fresh')
			expect(await registry.transition('viewer', 'retire', previous)).toBeUndefined()
			expect(await raw.read('viewer', 'fresh')).toBe('fresh')
			const retired = await registry.transition('viewer', 'retire', active!.epoch)
			expect(retired!.epoch).toBeGreaterThan(active!.epoch)
			expect(await raw.entries('viewer')).toEqual([])
			expect(await raw.pending('viewer')).toContain(null)
			expect(await raw.outbox!('viewer', (state) => state.holdCause)).toBe('retired')
			expect(await raw.read('other', 'row')).toBe('other')
			const fresh = await registry.transition('viewer', 'activate')
			expect(fresh!.epoch).toBe(retired!.epoch + 2)
			expect(await raw.pending('viewer')).not.toContain(null)
			expect(await raw.outbox!('viewer', (state) => state.held)).toBe(false)
		} finally {
			await fixture.cleanup()
		}
	},
)

for (const boundary of ['marker', 'deletion'] as const)
	test(`SQLite holds its cross-connection transaction while paused before ${boundary}`, async () => {
		const dir = await mkdtemp(join(tmpdir(), 'scope-transition-lock-'))
		const path = join(dir, 'scopes.db')
		const first = sqliteShim(path),
			second = sqliteShim(path)
		const reached = deferred(),
			release = deferred()
		let armed = false
		const pause = async (sql: string) => {
			if (
				armed &&
				(boundary === 'marker'
					? sql === 'SELECT state FROM cvx_sync_scopes WHERE scope=?'
					: sql === 'DELETE FROM cvx_sync_writes_v1 WHERE scope=?')
			) {
				armed = false
				reached.resolve()
				await release.promise
			}
		}
		const retiringStore = await sqliteAdapter({
			...first,
			withExclusiveTransactionAsync: (work) =>
				first.withExclusiveTransactionAsync((tx) =>
					work({
						...tx,
						async getFirstAsync(sql, ...params) {
							await pause(sql)
							return tx.getFirstAsync(sql, ...params)
						},
						async runAsync(sql, ...params) {
							await pause(sql)
							return tx.runAsync(sql, ...params)
						},
					}),
				),
		})
		const activeStore = await sqliteAdapter(second)
		const channel = createMemoryInvalidationChannel()
		const sender = openedScopeRegistry({ deployment: 'test', channel, adapter: retiringStore })
		const contender = openedScopeRegistry({ deployment: 'test', channel, adapter: activeStore })
		let retiring: ReturnType<typeof sender.purgeOtherScopes> | undefined
		let fresh: ReturnType<typeof openedScopeRegistry> | undefined
		try {
			await sender.adapter.write('viewer', 'old', 'private')
			armed = true
			retiring = sender.purgeOtherScopes({ keep: 'other' })
			await reached.promise
			// The real SQLite lock rejects the other connection; no activation or new work is accepted.
			await expect(contender.activate('viewer')).rejects.toThrow(/locked/)
			release.resolve()
			await retiring
			fresh = openedScopeRegistry({ deployment: 'test', channel, adapter: activeStore })
			await fresh.activate('viewer')
			await fresh.adapter.write('viewer', 'fresh', 'new row')
			await fresh.adapter.outbox!('viewer', (state) => {
				state.entries.push({
					id: 'fresh',
					name: 'write',
					args: '{}',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			expect(await activeStore.read('viewer', 'fresh')).toBe('new row')
			expect(
				await activeStore.outbox!('viewer', (state) => ({
					count: state.entries.length,
					held: state.held,
				})),
			).toEqual({ count: 1, held: false })
		} finally {
			release.resolve()
			await retiring
			fresh?.close()
			contender.close()
			sender.close()
			await first.closeAsync()
			await second.closeAsync()
			await rm(dir, { recursive: true, force: true })
		}
	})

for (const boundary of ['marker', 'deletion'] as const)
	test(`IndexedDB keeps other connections waiting at the ${boundary} boundary until commit`, async () => {
		const fixture = await testStorage('indexeddb')
		const channel = createMemoryInvalidationChannel()
		const sender = openedScopeRegistry({ deployment: 'test', channel, adapter: fixture.store })
		const current = openedScopeRegistry({ deployment: 'test', channel, adapter: fixture.peer })
		const reached = deferred()
		let released = false,
			armed = false
		function hold(store: IDBObjectStore) {
			armed = false
			// Real IDB transactions may span requests but cannot await arbitrary promises.
			// Keep requests outstanding so a second connection cannot commit until release.
			function tick() {
				if (released) return
				const request = store.get('__transition_test_keepalive__')
				request.onsuccess = tick
			}
			tick()
			reached.resolve()
		}
		const put = IDBObjectStore.prototype.put
		const remove = IDBObjectStore.prototype.delete
		const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
			this: IDBObjectStore,
			value,
			key,
		) {
			if (armed && boundary === 'marker' && this.name === 'scopes' && key === 'viewer') hold(this)
			return put.call(this, value, key)
		})
		const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
			this: IDBObjectStore,
			key,
		) {
			if (armed && boundary === 'deletion' && this.name === 'outbox') hold(this)
			return remove.call(this, key)
		})
		let retiring: ReturnType<typeof sender.purgeOtherScopes> | undefined,
			activating: Promise<void> | undefined
		try {
			await sender.adapter.write('viewer', 'old', 'private')
			await sender.adapter.outbox!('viewer', (state) => {
				state.entries.push({
					id: 'old',
					name: 'write',
					args: '{}',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			armed = true
			retiring = sender.purgeOtherScopes({ keep: 'other' })
			await reached.promise
			let activationSettled = false
			activating = current.activate('viewer')
			void activating.then(
				() => {
					activationSettled = true
				},
				() => {
					activationSettled = true
				},
			)
			await new Promise((yes) => setTimeout(yes, 10))
			expect(activationSettled).toBe(false)
			released = true
			await retiring
			await activating
			await current.adapter.write('viewer', 'fresh', 'new row')
			await current.adapter.outbox!('viewer', (state) => {
				state.entries.push({
					id: 'fresh',
					name: 'write',
					args: '{}',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			expect(await fixture.peer.read('viewer', 'fresh')).toBe('new row')
			expect(
				await fixture.peer.outbox!('viewer', (state) => ({
					ids: state.entries.map((entry) => entry.id),
					held: state.held,
				})),
			).toEqual({ ids: ['fresh'], held: false })
		} finally {
			released = true
			await retiring
			await activating
			putSpy.mockRestore()
			deleteSpy.mockRestore()
			current.close()
			sender.close()
			await fixture.cleanup()
		}
	})
