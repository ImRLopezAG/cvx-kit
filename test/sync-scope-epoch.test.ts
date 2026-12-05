// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { openedScopeRegistry } from '../src/sync/opened-scopes'
import { createBrowserInvalidationChannel } from '../src/sync/browser'
import type { SyncInvalidation } from '../src/sync/channel'
import { createKit } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'

// Queue transport delivery, rather than snapshotting listeners at publication time.
class DelayedBroadcast {
	static peers = new Set<DelayedBroadcast>()
	static jobs: (() => void)[] = []
	onmessage?: (event: { data: unknown }) => void
	constructor(readonly name: string) {
		DelayedBroadcast.peers.add(this)
	}
	postMessage(data: SyncInvalidation) {
		for (const peer of DelayedBroadcast.peers)
			if (peer !== this && peer.name === this.name)
				DelayedBroadcast.jobs.push(() => peer.onmessage?.({ data }))
	}
	close() {
		DelayedBroadcast.peers.delete(this)
	}
	static deliver() {
		for (const job of this.jobs.splice(0)) job()
	}
}

test.each(storageKinds)(
	'%s activated registry and collection ignore delayed old retirement but obey newer retirement',
	async (kind) => {
		vi.stubGlobal('BroadcastChannel', DelayedBroadcast)
		const fixture = await testStorage(kind)
		const name = crypto.randomUUID()
		const senderChannel = createBrowserInvalidationChannel(name)
		const receiverChannel = createBrowserInvalidationChannel(name)
		const sender = openedScopeRegistry({
			adapter: fixture.store,
			deployment: 'test',
			channel: senderChannel,
		})
		let current: ReturnType<typeof openedScopeRegistry> | undefined
		let kit: ReturnType<typeof createKit> | undefined
		let nativeWrites = 0
		try {
			await sender.adapter.write('viewer', 'old', 'private')
			await sender.purgeOtherScopes({ keep: 'other' })
			expect(DelayedBroadcast.jobs.length).toBeGreaterThan(0)
			await fixture.reopen()
			current = openedScopeRegistry({
				adapter: fixture.store,
				deployment: 'test',
				channel: receiverChannel,
			})
			await current.activate('viewer')
			kit = createKit({
				scope: 'viewer',
				adapter: current.adapter,
				client: {
					onUpdate(_ref, _args, yes) {
						queueMicrotask(() => yes([]))
						const stop = () => {}
						return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
					},
					async mutation(ref) {
						nativeWrites++
						// SAFETY: the only mutation in this fixture returns null.
						return null as FunctionReturnType<typeof ref>
					},
				},
			})
			const rows = kit.collection({
				id: 'rows',
				query: makeFunctionReference<'query', {}, { _id: string }[]>('scope:rows'),
				mutations: { write: makeFunctionReference<'mutation', {}, null>('scope:write') },
			})
			await rows.preload()
			DelayedBroadcast.deliver()
			expect(rows.utils.getState().status).not.toBe('closed')
			await current.adapter.write('viewer', 'fresh', 'new')
			await rows.mutations.write({})
			await rows.utils.awaitSync()
			expect(nativeWrites).toBe(1)
			// A newly issued retirement must still fence this same activation.
			const next = openedScopeRegistry({
				adapter: fixture.store,
				deployment: 'test',
				channel: senderChannel,
			})
			try {
				await next.purgeOtherScopes({ keep: 'other' })
			} finally {
				next.close()
			}
			DelayedBroadcast.deliver()
			expect(rows.utils.getState().status).toBe('closed')
			await expect(current.adapter.write('viewer', 'late', 'late')).rejects.toThrow('retired')
			expect(rows.utils.getState().status).toBe('closed')
			await expect(rows.mutations.write({})).rejects.toThrow(/closed|retired/)
			expect(nativeWrites).toBe(1)
		} finally {
			await kit?.close()
			current?.close()
			sender.close()
			senderChannel.close()
			receiverChannel.close()
			DelayedBroadcast.jobs = []
			vi.unstubAllGlobals()
			await fixture.cleanup()
		}
	},
)

test.each(storageKinds)('%s epoch survives payload purge and driver reopen', async (kind) => {
	const fixture = await testStorage(kind)
	try {
		const registry = fixture.store.scopeRegistry!
		expect(await registry.epoch('viewer')).toBe(0)
		expect(await registry.advanceEpoch('viewer')).toBe(1)
		expect(await registry.advanceEpoch('viewer')).toBe(2)
		await fixture.store.purge('viewer')
		await fixture.reopen()
		expect(await fixture.store.scopeRegistry!.epoch('viewer')).toBe(2)
		expect(await fixture.store.scopeRegistry!.advanceEpoch('viewer')).toBe(3)
		expect(await fixture.store.scopeRegistry!.epoch('other')).toBe(0)
	} finally {
		await fixture.cleanup()
	}
})

// Epoch binding lives in the opened-scope wrapper; the adapter epochs are covered above.
test.each(['memory'] as const)(
	'%s retirement arriving during initial epoch binding fences wrapper and collection',
	async (kind) => {
		const fixture = await testStorage(kind)
		const { createMemoryInvalidationChannel } = await import('../src/sync/channel')
		const channel = createMemoryInvalidationChannel()
		const raw = fixture.store
		await raw.scopeRegistry!.register('test', 'viewer')
		let release!: () => void
		const gate = new Promise<void>((yes) => {
			release = yes
		})
		let captured!: () => void
		const capturedEpoch = new Promise<void>((yes) => {
			captured = yes
		})
		const current = openedScopeRegistry({
			deployment: 'test',
			channel,
			adapter: {
				...raw,
				scopeRegistry: {
					...raw.scopeRegistry!,
					async epoch(scope) {
						const epoch = await raw.scopeRegistry!.epoch(scope)
						captured()
						await gate
						return epoch
					},
				},
			},
		})
		const sender = openedScopeRegistry({ deployment: 'test', channel, adapter: raw })
		const kit = createKit({
			scope: 'viewer',
			adapter: current.adapter,
			client: {
				onUpdate() {
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
				},
			},
		})
		const rows = kit.collection({
			id: 'rows',
			query: makeFunctionReference<'query', {}, { _id: string }[]>('scope:rows'),
		})
		rows.startSyncImmediate()
		try {
			const writing = current.adapter.write('viewer', 'late', 'private')
			void writing.catch(() => {})
			await capturedEpoch
			await sender.purgeOtherScopes({ keep: 'other' })
			release()
			await expect(writing).rejects.toThrow('retired')
			// Await the same initial binding that the collection listener uses.
			await expect(current.adapter.scopeEpoch!('viewer')).rejects.toThrow('retired')
			expect(rows.utils.getState().status).toBe('closed')
			expect(await raw.read('viewer', 'late')).toBeUndefined()
		} finally {
			release()
			await kit.close()
			current.close()
			sender.close()
			await fixture.cleanup()
		}
	},
)

test.each(['memory'] as const)(
	'%s failed epoch binding closes the session before rows can be displayed',
	async (kind) => {
		const fixture = await testStorage(kind)
		let fail = true
		const device = openedScopeRegistry({
			deployment: 'test',
			adapter: {
				...fixture.store,
				scopeRegistry: {
					...fixture.store.scopeRegistry!,
					async epoch(scope) {
						if (fail) {
							fail = false
							throw new Error('epoch storage failed')
						}
						return fixture.store.scopeRegistry!.epoch(scope)
					},
				},
			},
		})
		const kit = createKit({
			scope: 'viewer',
			adapter: device.adapter,
			client: {
				onUpdate(_q, _a, yes) {
					queueMicrotask(() => yes([{ _id: 'private' }]))
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
				},
			},
		})
		const rows = kit.collection({
			id: 'rows',
			query: makeFunctionReference<'query', {}, { _id: string }[]>('scope:rows'),
		})
		try {
			await rows.preload().catch(() => {})
			await expect.poll(() => rows.utils.getState().status).toBe('closed')
			expect(rows.size).toBe(0)
			await expect(device.adapter.write('viewer', 'late', 'private')).rejects.toThrow('retired')
		} finally {
			await kit.close().catch(() => {})
			device.close()
			await fixture.cleanup()
		}
	},
)
