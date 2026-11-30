// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('rows:list')
const rename = makeFunctionReference<'mutation', { name: string }, null>('rows:rename')
function net() {
	let online = true,
		receive!: (rows: { _id: string; name: string }[]) => void
	// SAFETY: fixture only dispatches its declared row query and null-result rename.
	const client: KitClient = {
		onUpdate(_r, _a, yes) {
			receive = yes
			return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
		},
		connectionState: () => ({ isWebSocketConnected: online }),
		mutation: (async () => null) as NonNullable<KitClient['mutation']>,
	}
	return {
		client,
		offline() {
			online = false
		},
		rows() {
			receive([{ _id: 'one', name: 'before' }])
		},
	}
}
for (const kind of storageKinds)
	for (const delivery of ['queued', 'sent', 'uncertain'] as const)
		test(`${kind}: rebuild ${delivery} prediction before restored-row publication`, async () => {
			const storage = await testStorage(kind),
				first = net()
			const options = {
				id: 'rows',
				scope: 'restore-prediction',
				query,
				adapter: storage.store,
				mutations: {
					rename: {
						mutation: rename,
						optimistic: (
							args: { name: string },
							tx: { update(key: string, f: (r: { name: string }) => void): void },
						) =>
							tx.update('one', (r) => {
								r.name = args.name
							}),
					},
				},
			}
			const c = kitCollection({ ...options, client: first.client })
			try {
				void c.preload()
				first.rows()
				await c.utils.awaitSync()
				first.offline()
				void c.mutations.rename({ name: 'after' }).catch(() => {})
				await c.utils.flushWrites()
				expect(c.toArray[0].name).toBe('after')
				await c.utils.close()
				if (delivery !== 'queued')
					await storage.store.outbox!('restore-prediction', (s) => {
						Object.assign(s.entries[0], {
							delivery: 'sent',
							sentBy: 'old',
							sentAttempt: 'old',
							owner: 'old',
							leaseUntil: Date.now() + 30000,
						})
					})
				const next = net()
				next.offline()
				const bootstrap = kitCollection({
					id: 'bootstrap',
					scope: options.scope,
					query,
					adapter: storage.store,
					client: next.client,
				})
				await bootstrap.utils.flushWrites()
				const warm = kitCollection({ ...options, client: next.client }),
					frames: string[][] = []
				const stop = warm.subscribeChanges(() => {
					const rows = warm.toArray
					if (rows.length) frames.push(rows.map((r) => r.name))
				})
				await warm.preload()
				await expect.poll(() => warm.toArray[0]?.name).toBe('after')
				expect(frames.length).toBeGreaterThan(0)
				expect(frames.every((f) => f[0] === 'after')).toBe(true)
				expect(warm.utils.getWriteState().pendingCount).toBe(1)
				stop.unsubscribe()
				await warm.utils.close()
			} finally {
				await c.utils.close()
				await storage.cleanup()
			}
		})
for (const kind of storageKinds)
	for (const missing of [false, true, 'primary'] as const)
		test(`${kind}: reconstruct cross-collection proposals and isolate scopes (missing target=${missing})`, async () => {
			const storage = await testStorage(kind),
				first = net()
			const make = (client: KitClient, scope: string) => {
				const other = kitCollection({ id: 'other', scope, query, adapter: storage.store, client })
				const primary = kitCollection({
					id: 'primary',
					scope,
					query,
					adapter: storage.store,
					client,
					mutations: {
						rename: {
							mutation: rename,
							optimistic: (args, tx) => {
								tx.update('one', (r) => {
									r.name = args.name
								})
								tx.in(other).update('one', (r) => {
									r.name = args.name
								})
							},
						},
					},
				})
				return { primary, other }
			}
			const pair = make(first.client, 'cross'),
				receive = new Map<string, (rows: { _id: string; name: string }[]) => void>()
			// Each collection has a distinct live subscription even though the query is shared.
			await pair.primary.utils.close()
			// SAFETY: fixture only dispatches its declared row query and null-result rename.
			const network: KitClient = {
				connectionState: () => ({ isWebSocketConnected: true }),
				onUpdate(_r, _a, yes) {
					receive.set(String(receive.size), yes)
					return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
				},
				mutation: (async () => null) as NonNullable<KitClient['mutation']>,
			}
			const live = make(network, 'cross')
			void live.other.preload()
			void live.primary.preload()
			for (const yes of receive.values()) yes([{ _id: 'one', name: 'before' }])
			await Promise.all([live.primary.utils.awaitSync(), live.other.utils.awaitSync()])
			network.connectionState = () => ({ isWebSocketConnected: false })
			void live.primary.mutations.rename({ name: 'after' }).catch(() => {})
			await live.primary.utils.flushWrites()
			await live.primary.utils.close()
			if (missing) {
				for (const entry of await storage.store.entries('cross'))
					if (entry.key.includes(missing === 'primary' ? 'primary' : 'other'))
						await storage.store.remove('cross', entry.key)
			}
			const offline = net()
			offline.offline()
			const warm = make(offline.client, 'cross'),
				frames: string[] = []
			const a = warm.primary.subscribeChanges(() => {
				if (warm.primary.size) frames.push(warm.primary.toArray[0].name)
			})
			const b = warm.other.subscribeChanges(() => {
				if (warm.other.size) frames.push(warm.other.toArray[0].name)
			})
			if (missing === 'primary') await warm.other.preload()
			else if (missing) await warm.primary.preload()
			else await Promise.all([warm.primary.preload(), warm.other.preload()])
			if (missing !== 'primary')
				expect(warm.primary.toArray[0].name).toBe(missing ? 'before' : 'after')
			if (missing) {
				expect(warm.primary.utils.getWriteState().predictionErrors).toHaveLength(1)
				if (missing === 'primary') expect(warm.other.toArray[0].name).toBe('before')
			} else expect(warm.other.toArray[0].name).toBe('after')
			expect(frames.every((x) => x === (missing ? 'before' : 'after'))).toBe(true)
			const isolated = make(offline.client, 'different')
			void isolated.primary.preload()
			await isolated.primary.utils.flushWrites()
			expect(isolated.primary.utils.getWriteState().pendingCount).toBe(0)
			a.unsubscribe()
			b.unsubscribe()
			await warm.primary.utils.close()
			await isolated.primary.utils.close()
			await storage.cleanup()
		})
