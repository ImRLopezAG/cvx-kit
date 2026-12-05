// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
	memoryAdapter,
	createMemoryInvalidationChannel,
	createKit,
	lastKnownScope,
} from '../src/sync'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import type { DeliveryWrite } from '../src/sync/delivery'
import { validInvalidation } from '../src/sync/channel'
import { expoAdapter } from '../src/sync/expo'
import { sqliteShim } from './fixture-sync/sqlite-shim'
import { storageKinds, testStorage } from './fixture-sync/stores'

test.each(storageKinds)(
	'%s remembers scopes across sessions and purges all other viewers',
	async (kind) => {
		const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
		const fixture = await testStorage(kind)
		try {
			let registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'production' })
			for (const scope of ['forgotten-viewer', 'previous-viewer', 'current-viewer']) {
				await registry.register(scope)
				await fixture.store.write(scope, 'private-args', 'private-row')
				await fixture.store.outbox!(scope, (state) => {
					state.entries.push({
						id: 'write',
						name: 'private:write',
						args: 'private-args',
						fingerprint: 'v1',
						createdAt: 1,
					})
					state.failed.push({
						id: 'failed',
						name: 'private:write',
						args: 'private-args',
						message: 'failed',
						createdAt: 1,
					})
				})
			}
			await registry.register('forgotten-viewer')
			const other = openedScopeRegistry({ adapter: fixture.store, deployment: 'preview' })
			await other.register('preview-viewer')
			await fixture.store.write('preview-viewer', 'private-args', 'preview-row')
			await fixture.reopen()
			registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'production' })
			expect((await registry.scopes()).sort()).toEqual([
				'current-viewer',
				'forgotten-viewer',
				'previous-viewer',
			])
			expect(await registry.purgeOtherScopes({ keep: 'current-viewer' })).toEqual({
				purged: ['forgotten-viewer', 'previous-viewer'],
				superseded: [],
			})
			for (const scope of ['forgotten-viewer', 'previous-viewer']) {
				expect(await fixture.store.read(scope, 'private-args')).toBeUndefined()
				expect(
					await fixture.store.outbox!(scope, (state) => [
						state.entries.length,
						state.failed.length,
					]),
				).toEqual([0, 0])
			}
			expect(await fixture.store.read('current-viewer', 'private-args')).toBe('private-row')
			expect(await fixture.store.outbox!('current-viewer', (state) => state.entries.length)).toBe(1)
			expect(await fixture.store.read('preview-viewer', 'private-args')).toBe('preview-row')
			expect(
				await openedScopeRegistry({ adapter: fixture.store, deployment: 'preview' }).scopes(),
			).toEqual(['preview-viewer'])
			await registry.purgeOtherScopes({ keep: 'signed-out' })
			expect(await fixture.store.read('current-viewer', 'private-args')).toBeUndefined()
			expect(await fixture.store.outbox!('current-viewer', (state) => state.entries.length)).toBe(0)
		} finally {
			await fixture.cleanup()
		}
	},
)

// Per-adapter purge and activation are covered above; the recipe runs on memory.
test.each((['missing', 'stale'] as const).map((hint) => ({ kind: 'memory' as const, hint })))(
	'$kind published sign-in recipe reopens an inventoried confirmed scope with a $hint hint',
	async ({ kind, hint }) => {
		const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
		const fixture = await testStorage(kind)
		const values = new Map<string, string>()
		const saved = lastKnownScope({
			deployment: 'test',
			viewer: 'viewer',
			storage: {
				getItem: (key) => values.get(key) ?? null,
				setItem: (key, value) => {
					values.set(key, value)
				},
				removeItem: (key) => {
					values.delete(key)
				},
			},
		})
		const confirmedScope = 'test:viewer:confirmed-grants'
		const staleScope = 'test:viewer:old-grants'
		let device = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
		let kit: ReturnType<typeof createKit> | undefined
		let nativeWrites = 0
		const client: Parameters<typeof createKit>[0]['client'] = {
			onUpdate(_q, _args, yes) {
				queueMicrotask(() => yes([]))
				const release = () => {}
				return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
			},
			async mutation(ref) {
				nativeWrites++
				// SAFETY: this recipe only invokes the declared null-returning write mutation.
				return null as FunctionReturnType<typeof ref>
			},
		}
		try {
			await device.adapter.write(confirmedScope, 'saved', 'old-private-row')
			await device.adapter.write(staleScope, 'saved', 'old-stale-row')
			if (hint === 'stale') saved.write(staleScope)
			for (const scope of [confirmedScope, staleScope]) {
				await device.adapter.outbox!(scope, (state) => {
					const entry: DeliveryWrite = {
						id: scope,
						name: 'scope:write',
						args: '{}',
						fingerprint: 'confirmed\nwrite\nscope:write',
						createdAt: 1,
						collectionId: 'confirmed',
						targets: ['confirmed'],
						delivery: 'queued',
						clientKey: 'sync:local:' + scope,
					}
					state.entries.push(entry)
				})
			}
			// A hint authorizes provisional reads only; no inventory cleanup before confirmation.
			const scope = saved.read()
			if (scope) expect(await device.adapter.read(scope, 'saved')).toBe('old-stale-row')
			device.close()
			device = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
			const cleanup = await device.purgeOtherScopes({ keep: confirmedScope })
			expect(cleanup).toEqual({ purged: [staleScope], superseded: [] })
			if (cleanup.superseded.length) throw new Error('Resolve competing sign-in before opening')
			await device.activate(confirmedScope)
			expect(await fixture.store.read(confirmedScope, 'saved')).toBe('old-private-row')
			expect(await fixture.store.outbox!(confirmedScope, (state) => state.entries.length)).toBe(1)
			expect(await fixture.store.read(staleScope, 'saved')).toBeUndefined()
			expect(await fixture.store.outbox!(staleScope, (state) => state.entries.length)).toBe(0)
			kit = createKit({ client, adapter: device.adapter, scope: confirmedScope })
			saved.write(confirmedScope)
			const collection = kit!.collection({
				id: 'confirmed',
				query: makeFunctionReference<'query', {}, { _id: string }[]>('scope:rows'),
				mutations: { write: makeFunctionReference<'mutation', {}, null>('scope:write') },
			})
			await collection.preload()
			await collection.mutations.write({})
			await collection.utils.awaitSync()
			expect(nativeWrites).toBe(2)
			expect(saved.read()).toBe(confirmedScope)
			expect(await fixture.store.read(confirmedScope, 'saved')).toBe('old-private-row')
		} finally {
			await kit?.close()
			device.close()
			await fixture.cleanup()
		}
	},
)

test.each(storageKinds)(
	'%s automatically registers before persistence and fences retired adapters',
	async (kind) => {
		const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
		const fixture = await testStorage(kind)
		const channel = createMemoryInvalidationChannel()
		const registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'test', channel })
		try {
			await registry.adapter.write('old', 'private-args', 'private-row')
			await registry.adapter.outbox!('queue-only', (state) => {
				state.entries.push({
					id: 'write',
					name: 'private:write',
					args: 'private-args',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			expect((await registry.scopes()).sort()).toEqual(['old', 'queue-only'])
			expect(await fixture.store.entries('queue-only')).toEqual([])
			const events: string[] = []
			const unsubscribe = channel.subscribe((message) =>
				events.push(message.kind + ':' + message.scope),
			)
			await registry.purgeOtherScopes({ keep: ['queue-only'] })
			unsubscribe()
			expect(events).toEqual(['retire:old'])
			expect(await fixture.store.pending('old')).toContain(null)
			expect(await fixture.store.outbox!('old', (state) => [state.held, state.holdCause])).toEqual([
				true,
				'retired',
			])
			await expect(registry.adapter.write('old', 'late', 'private-row')).rejects.toThrow('retired')
			await expect(
				registry.adapter.outbox!('old', (state) => {
					state.held = false
				}),
			).rejects.toThrow('retired')
			expect(await fixture.store.entries('old')).toEqual([])
			expect((await fixture.store.write('old', 'late-raw-write', 'private-row')).admitted).toBe(
				false,
			)
			await expect(registry.adapter.unmark('old', null)).rejects.toThrow('retired')
			expect(await fixture.store.pending('old')).toContain(null)
		} finally {
			registry.close()
			await fixture.cleanup()
		}
	},
)

test('registration rejection prevents saving rows and outbox args and can be retried', async () => {
	const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
	const raw = memoryAdapter()
	let fail = true
	const registry = openedScopeRegistry({
		deployment: 'test',
		adapter: {
			...raw,
			scopeRegistry: {
				...raw.scopeRegistry!,
				list: (deployment) => raw.scopeRegistry!.list(deployment),
				async register(deployment, scope) {
					if (fail) throw new Error('registry unavailable')
					await raw.scopeRegistry!.register(deployment, scope)
				},
			},
		},
	})
	try {
		await expect(registry.adapter.write('old', 'key', 'row')).rejects.toThrow(
			'registry unavailable',
		)
		await expect(
			registry.adapter.outbox!('old', (state) => {
				state.held = true
			}),
		).rejects.toThrow('registry unavailable')
		expect(await raw.entries('old')).toEqual([])
		fail = false
		await registry.adapter.write('old', 'key', 'row')
		expect(await registry.scopes()).toEqual(['old'])
	} finally {
		registry.close()
	}
})

test('Expo registry survives closing and reopening the underlying SQLite database', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'sync-scope-expo-'))
	const path = join(directory, 'store.db')
	let handle = sqliteShim(path)
	try {
		let adapter = await expoAdapter(handle)
		await adapter.scopeRegistry!.register('production', 'old')
		await handle.closeAsync()
		handle = sqliteShim(path)
		adapter = await expoAdapter(handle)
		expect(await adapter.scopeRegistry!.list('production')).toEqual(['old'])
	} finally {
		await handle.closeAsync()
		await rm(directory, { recursive: true, force: true })
	}
})

test('retirement channel messages only accept a whole scope identity and durable epoch', () => {
	for (const epoch of [undefined, 0, -1, NaN, Infinity, 1.5, '1'])
		expect(
			validInvalidation(
				{ scope: 'old', identity: null, kind: 'retire', origin: 'host', epoch },
				'old',
			),
		).toBe(false)
	expect(
		validInvalidation(
			{ scope: 'old', identity: null, kind: 'retire', origin: 'host', epoch: 1 },
			'old',
		),
	).toBe(true)
	expect(
		validInvalidation(
			{ scope: 'old', identity: 'key', kind: 'retire', origin: 'host', epoch: 1 },
			'old',
		),
	).toBe(false)
})

test.each(storageKinds)(
	'%s fresh authenticated activation clears retirement without reviving leftover writes',
	async (kind) => {
		const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
		const fixture = await testStorage(kind)
		const old = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
		let fresh: ReturnType<typeof openedScopeRegistry> | undefined
		try {
			await old.adapter.write('viewer', 'old', 'private-row')
			await old.purgeOtherScopes({ keep: 'other-viewer' })
			// A retired string may be explicitly activated again on this wrapper.
			// Leave it retired here to exercise fresh-wrapper recovery below.
			// A failed earlier cleanup may have left queue bytes behind a retirement hold.
			await fixture.store.outbox!('viewer', (state) => {
				state.entries.push({
					id: 'leftover',
					name: 'private:write',
					args: 'private-args',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			fresh = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
			await fresh.activate('viewer')
			expect(
				await fixture.store.outbox!('viewer', (state) => [
					state.entries.length,
					state.held,
					state.holdCause,
				]),
			).toEqual([0, false, undefined])
			expect(await fixture.store.pending('viewer')).not.toContain(null)
			await fresh.adapter.write('viewer', 'new', 'new-row')
			expect(await fresh.adapter.read('viewer', 'new')).toBe('new-row')
			await fresh.adapter.outbox!('viewer', (state) => {
				state.entries.push({
					id: 'new',
					name: 'write',
					args: '{}',
					fingerprint: 'v1',
					createdAt: 2,
				})
			})
			expect(
				await fixture.store.outbox!('viewer', (state) => state.entries.map((item) => item.id)),
			).toEqual(['new'])
			await expect(old.adapter.write('viewer', 'late', 'old-row')).rejects.toThrow('retired')
			await fresh.adapter.outbox!('half-purged', (state) => {
				state.entries.push({
					id: 'leftover',
					name: 'write',
					args: '{}',
					fingerprint: 'v1',
					createdAt: 1,
				})
			})
			await fixture.store.mark('half-purged', null)
			await fresh.activate('half-purged')
			expect(
				await fixture.store.outbox!('half-purged', (state) => [state.entries.length, state.held]),
			).toEqual([0, false])
			await fresh.adapter.outbox!('manual', (state) => {
				state.held = true
				state.holdCause = 'manual'
			})
			await fresh.activate('manual')
			expect(await fixture.store.outbox!('manual', (state) => state.holdCause)).toBe('manual')
		} finally {
			old.close()
			fresh?.close()
			await fixture.cleanup()
		}
	},
)

// A caller must name the authoritative survivor even when there is no saved hint.
// The survivor list is checked before any storage access, so one adapter suffices.
test.each(['memory'] as const)(
	'%s rejects empty destructive cleanup without touching payloads',
	async (kind) => {
		const { openedScopeRegistry } = await import('../src/sync/opened-scopes')
		const fixture = await testStorage(kind)
		const device = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
		try {
			await device.adapter.write('current', 'saved', 'private')
			// @ts-expect-error Empty survivor lists must also fail at the type boundary.
			await expect(device.purgeOtherScopes({ keep: [] })).rejects.toThrow('confirmed')
			await expect(device.purgeOtherScopes({ keep: '' })).rejects.toThrow('confirmed')
			// @ts-expect-error A missing survivor is never permission to delete every viewer.
			await expect(device.purgeOtherScopes()).rejects.toThrow('confirmed')
			expect(await device.adapter.read('current', 'saved')).toBe('private')
		} finally {
			device.close()
			await fixture.cleanup()
		}
	},
)
