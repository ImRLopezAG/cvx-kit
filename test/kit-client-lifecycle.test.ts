// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { ConvexError } from 'convex/values'
import { LocalClientError } from '../src/sync/client'
import { kitCollection, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'

// Only the wire is inert; subscriptions, queries and close use the installed SDK.
class Socket {
	onopen?: () => void
	onclose?: () => void
	constructor() {
		queueMicrotask(() => this.onopen?.())
	}
	send() {}
	close() {
		queueMicrotask(() => this.onclose?.())
	}
}
const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:list')
for (const kind of storageKinds)
	for (const sdkKind of ['react', 'simple'] as const)
		for (const mode of ['before-open', 'before-query', 'during-query'] as const)
			test(`${kind}: ${sdkKind} closed ${mode} query keeps saved rows`, async () => {
				const storage = await testStorage(kind)
				const seed = kitCollection({
					id: 'rows',
					scope: 'lifecycle',
					query,
					adapter: storage.store,
					client: {
						onUpdate(_r, _a, yes) {
							queueMicrotask(() => yes([{ _id: 'saved' }]))
							const release = () => {}
							return Object.assign(release, {
								unsubscribe: release,
								getCurrentValue: () => undefined,
							})
						},
					},
				})
				await seed.preload()
				await seed.utils.awaitSync()
				await seed.utils.close()
				// SAFETY: the inert socket implements the methods used by the real SDK transport.
				const socket: unknown = Socket
				// SAFETY: Socket provides the open/send/close operations the SDK uses.
				const options = { webSocketConstructor: socket as typeof WebSocket, logger: false as const }
				const sdk =
					sdkKind === 'react'
						? new ConvexReactClient('https://example.convex.cloud', options)
						: new ConvexClient('https://example.convex.cloud', options)
				if (mode === 'before-open') await sdk.close()
				const c = kitCollection({
					id: 'rows',
					scope: 'lifecycle',
					query,
					client: sdk,
					adapter: storage.store,
				})
				try {
					await c.preload()
					await expect.poll(() => c.toArray.map((row) => row._id)).toEqual(['saved'])
					if (mode === 'before-query') await sdk.close()
					const refresh = c.utils.refresh()
					void refresh.catch(() => {})
					if (mode === 'during-query') await sdk.close()
					const outcome = await Promise.race([
						refresh.then(
							() => 'resolved',
							() => 'rejected',
						),
						new Promise<string>((r) => setTimeout(() => r('pending'), 100)),
					])
					expect(outcome).toBe('rejected')
					expect(c.toArray.map((row) => row._id)).toEqual(['saved'])
					expect(c.utils.getState().status).toBe('stale')
					await c.utils.close()
					expect(await storage.store.entries('lifecycle')).toHaveLength(1)
				} finally {
					await sdk.close()
					await c.utils.close()
					await storage.cleanup()
				}
			})
for (const kind of storageKinds)
	test(`${kind}: a late query error cannot classify or mutate a closed kit`, async () => {
		const storage = await testStorage(kind)
		let reject!: (error: Error) => void
		const client: KitClient = {
			onUpdate(_ref, _args, receive) {
				queueMicrotask(() => receive([{ _id: 'saved' }]))
				const release = () => {}
				return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
			},
			query: () =>
				new Promise<never>((_yes, no) => {
					reject = no
				}),
		}
		const c = kitCollection({
			id: 'rows',
			scope: 'late-query',
			query,
			client,
			adapter: storage.store,
		})
		try {
			await c.preload()
			await c.utils.awaitSync()
			const refresh = c.utils.refresh()
			void refresh.catch(() => {})
			await c.utils.close()
			reject(new Error('late plain handler failure'))
			expect(await refresh.catch((cause) => cause)).toBeInstanceOf(LocalClientError)
			expect(c.utils.getState().status).toBe('closed')
			await c.utils.close()
			expect(await storage.store.entries('late-query')).toHaveLength(1)
		} finally {
			await c.utils.close()
			await storage.cleanup()
		}
	})
for (const kind of storageKinds)
	for (const refusal of ['convex-error', 'plain-error'] as const)
		test(`${kind}: a ${refusal} refusal delivered before the client closes still clears saved rows`, async () => {
			const storage = await testStorage(kind)
			let reject: ((cause: Error) => void) | undefined
			let subscriptions = 0
			const release = () => {}
			const client: KitClient & { close(): void } = {
				onUpdate(_r, _a, yes, no) {
					if (subscriptions++) reject = no!
					else queueMicrotask(() => yes([{ _id: 'secret' }]))
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
				query: async () => {
					throw new Error('SDK reads must use the subscription boundary')
				},
				close() {},
			}
			const rows = kitCollection({
				id: 'rows',
				scope: 'close-race',
				query,
				adapter: storage.store,
				client,
			})
			try {
				await rows.preload()
				await rows.utils.awaitSync()
				await expect.poll(() => storage.store.entries('close-race').then((e) => e.length)).toBe(1)
				const refresh = rows.utils.refresh().catch((cause: unknown) => cause)
				reject!(
					refusal === 'convex-error'
						? new ConvexError({ code: 'UNAUTHENTICATED' })
						: new Error('Uncaught Error: not signed in'),
				)
				client.close()
				await refresh
				await expect.poll(() => rows.has('secret')).toBe(false)
				await expect.poll(() => storage.store.entries('close-race').then((e) => e.length)).toBe(0)
			} finally {
				await rows.utils.close()
				await storage.cleanup()
			}
		})
