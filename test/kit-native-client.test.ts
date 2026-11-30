// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { clientBoundary, LocalClientError } from '../src/sync/client'
import { kitCollection, type KitClient } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { restoreTransport } from './fixture-sync/restore'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:list')
for (const sdk of ['simple', 'react'] as const)
	for (const read of ['query', 'subscription'] as const)
		for (const outcome of ['failure', 'success', 'local-close'] as const)
			test(`${sdk}: native ${read} preserves ${outcome} immediately before close`, async () => {
				const net = nativeClient(sdk),
					boundary = clientBoundary(net.client)
				let release = () => {}
				const result =
					read === 'query'
						? boundary.query!(query, {})
						: new Promise((resolve, reject) => {
								if ('onUpdate' in boundary) release = boundary.onUpdate(query, {}, resolve, reject)
							})
				const settled = result.then(
					(value) => ({ value }),
					(error) => ({ error }),
				)
				net.open()
				try {
					const id = net.adds()[0]!.queryId
					if (outcome !== 'local-close') {
						net.transition(id, outcome, [{ _id: 'server' }])
					}
					await net.client.close()
					if (read === 'query' && outcome !== 'local-close')
						expect(net.removes().map((remove) => remove.queryId)).toContain(id)
					const answer = await settled
					if (outcome === 'success') expect(answer).toEqual({ value: [{ _id: 'server' }] })
					else {
						expect(answer).toHaveProperty('error')
						if ('error' in answer) {
							expect(answer.error instanceof LocalClientError).toBe(outcome === 'local-close')
							if (outcome === 'failure') expect(answer.error.data).toEqual({ code: 'FORBIDDEN' })
						}
					}
				} finally {
					release()
					await net.client.close()
				}
			})

const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { numItems: number; cursor: string | null } },
	{ page: { _id: string; value: number }[]; continueCursor: string; isDone: boolean }
>('rows:pages')
const mutation = makeFunctionReference<'mutation', {}, string>('rows:write')
for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		for (const outcome of ['failure', 'local-close'] as const)
			test(`${kind}: ${sdk} paginated recovery ${outcome} has separate fresh args and durable cache provenance`, async () => {
				const storage = await testStorage(kind),
					seedNet = restoreTransport(4)
				const common = {
					id: 'rows',
					scope: 'native-recovery',
					query: pages,
					pageSize: 2,
					adapter: storage.store,
					mutations: { write: mutation },
				}
				const seed = kitCollection({ ...common, client: seedNet.client })
				await seed.preload()
				await seed.utils.awaitSync()
				await seed.loadMore()
				await seed.utils.close()
				await storage.store.outbox!(common.scope, (state) => {
					const entry: DeliveryWrite = {
						id: 'sent',
						name: 'rows:write',
						args: '{}',
						fingerprint: 'rows\nwrite\nrows:write',
						createdAt: 1,
						collectionId: 'rows',
						targets: ['rows'],
						delivery: 'sent',
						sentBy: 'dead-owner',
					}
					state.entries.push(entry)
				})
				const net = nativeClient(sdk),
					rows = kitCollection({ ...common, client: net.client })
				try {
					await rows.preload()
					expect(rows.toArray).toHaveLength(4)
					net.open()
					await expect
						.poll(() => net.adds().filter((add) => !('id' in add.args[0]!.paginationOpts!)).length)
						.toBe(1)
					const fresh = net.adds().find((add) => !('id' in add.args[0]!.paginationOpts!))!
					const active = net.adds().filter((add) => add.queryId !== fresh.queryId)
					expect(active).toHaveLength(2)
					expect(active.every((add) => 'id' in add.args[0]!.paginationOpts!)).toBe(true)
					if (outcome === 'failure') net.transition(fresh.queryId, 'failure')
					await net.client.close()
					await expect
						.poll(() => rows.utils.getState().status)
						.toBe(outcome === 'failure' ? 'error' : 'stale')
					expect(rows.toArray).toHaveLength(outcome === 'failure' ? 0 : 4)
					await rows.utils.close()
					expect(await storage.store.entries(common.scope)).toHaveLength(
						outcome === 'failure' ? 0 : 1,
					)
					await storage.reopen()
					const offlineNet = nativeClient(sdk)
					offlineNet.open()
					await offlineNet.client.close()
					const offline = kitCollection({
						...common,
						adapter: storage.store,
						client: offlineNet.client,
					})
					try {
						void offline.preload().catch(() => {})
						if (outcome === 'local-close') await expect.poll(() => offline.toArray.length).toBe(4)
						await new Promise<void>((resolve) => setImmediate(resolve))
						expect(offline.toArray).toHaveLength(outcome === 'failure' ? 0 : 4)
					} finally {
						await offline.utils.close()
					}
				} finally {
					await rows.utils.close()
					await net.client.close()
					await storage.cleanup()
				}
			})

for (const timing of ['synchronous', 'cached', 'close'] as const)
	for (const outcome of ['success', 'failure'] as const)
		test(`one-shot watcher releases once on ${timing} ${outcome}`, async () => {
			let releases = 0
			const failure = new Error('server refusal')
			const client: KitClient & { close(): void } = {
				onUpdate(_ref, _args, receive, fail) {
					if (timing === 'synchronous') {
						if (outcome === 'failure') fail?.(failure)
						else receive([])
					}
					const release = () => {
						releases++
					}
					return Object.assign(release, {
						unsubscribe: release,
						getCurrentValue() {
							if (timing !== 'cached') return undefined
							if (outcome === 'failure') throw failure
							return []
						},
					})
				},
				query: async () => {
					throw new Error('must use watcher')
				},
				close() {},
			}
			const boundary = clientBoundary(client)
			const result = boundary.query!(query, {}).catch((error) => error)
			if (timing === 'close' || timing === 'cached') client.close()
			expect(await result).toEqual(
				timing !== 'synchronous'
					? expect.any(LocalClientError)
					: outcome === 'failure'
						? failure
						: [],
			)
			expect(releases).toBe(1)
			client.close()
			expect(releases).toBe(1)
		})

for (const sdk of ['simple', 'react'] as const) {
	for (const outcome of ['success', 'failure'] as const)
		test(`${sdk}: unobserved SDK cache waits for changed ${outcome}`, async () => {
			const net = nativeClient(sdk)
			const raw = net.client
			const release =
				'onUpdate' in raw
					? raw.onUpdate(
							query,
							{},
							() => {},
							() => {},
						)
					: raw.watchQuery(query, {}).onUpdate(() => {})
			net.open()
			const id = net.adds()[0]!.queryId
			net.transition(id, 'success', [{ _id: 'old' }])
			await new Promise<void>((r) => setImmediate(r))
			let answer: 'pending' | 'success' | { _id: string }[] | Error = 'pending'
			const pending = clientBoundary(raw).query!(query, {}).then(
				(value) => {
					answer = value
				},
				(error) => {
					answer = error
				},
			)
			await new Promise((r) => setTimeout(r, 5))
			try {
				expect(answer).toBe('pending')
				net.transition(id, outcome, [{ _id: 'new' }])
				await pending
				if (outcome === 'success') expect(answer).toEqual([{ _id: 'new' }])
				else expect(answer).toHaveProperty('data', { code: 'FORBIDDEN' })
			} finally {
				release()
				await raw.close()
			}
		})
	for (const kind of storageKinds)
		test(`${kind}: ${sdk} repeated unanswered refresh closes with shared SDK alive`, async () => {
			const storage = await testStorage(kind),
				net = nativeClient(sdk)
			try {
				for (let lifetime = 0; lifetime < 3; lifetime++) {
					const rows = kitCollection({
						id: `abandon-${lifetime}`,
						scope: `abandon-${lifetime}`,
						client: net.client,
						query: makeFunctionReference<'query'>(`rows:abandon${lifetime}`),
						adapter: storage.store,
					})
					void rows.preload().catch(() => {})
					if (!lifetime) net.open()
					let answer: 'pending' | 'success' | { _id: string }[] | Error = 'pending'
					void rows.utils.refresh().then(
						() => {
							answer = 'success'
						},
						(error) => {
							answer = error
						},
					)
					await new Promise<void>((r) => setImmediate(r))
					await rows.utils.close()
					await new Promise<void>((r) => setImmediate(r))
					expect(answer).toBeInstanceOf(LocalClientError)
					expect(net.removes().length).toBe(net.adds().length)
				}
			} finally {
				await net.client.close()
				await storage.cleanup()
			}
		})
}

for (const sdk of ['simple', 'react'] as const)
	for (const outcome of ['success', 'failure'] as const)
		test(`${sdk}: observed connected cache expires on disconnect until new ${outcome}`, async () => {
			const net = nativeClient(sdk),
				boundary = clientBoundary(net.client)
			const release =
				'onUpdate' in boundary
					? boundary.onUpdate(
							query,
							{},
							() => {},
							() => {},
						)
					: () => {}
			net.open()
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'old' }])
			try {
				expect(await boundary.query!(query, {})).toEqual([{ _id: 'old' }])
				net.disconnect()
				let answer: 'pending' | 'success' | { _id: string }[] | Error = 'pending'
				const result = boundary.query!(query, {}).then(
					(value) => {
						answer = value
					},
					(error) => {
						answer = error
					},
				)
				await new Promise((r) => setTimeout(r, 5))
				expect(answer).toBe('pending')
				await net.reconnect()
				await new Promise((r) => setTimeout(r, 5))
				expect(answer).toBe('pending')
				net.transition(net.adds()[0]!.queryId, outcome, [{ _id: 'new' }])
				await result
				if (outcome === 'success') expect(answer).toEqual([{ _id: 'new' }])
				else expect(answer).toHaveProperty('data', { code: 'FORBIDDEN' })
			} finally {
				release()
				await net.client.close()
			}
		})

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		for (const stale of ['positive', 'negative'] as const)
			test(`${kind}: ${sdk} uncertain recovery ignores disconnected stale ${stale}`, async () => {
				const storage = await testStorage(kind),
					net = nativeClient(sdk)
				const common = {
					id: 'rows',
					scope: 'stale-recovery',
					query,
					adapter: storage.store,
					mutations: {
						write: {
							mutation,
							landed: (_args: {}, rows: readonly { _id: string }[]) =>
								rows.some((row) => row._id === 'landed'),
						},
					},
				}
				const seed = kitCollection({
					...common,
					client: {
						onUpdate(_ref, _args, receive) {
							queueMicrotask(() => receive([{ _id: 'saved' }]))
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
				await storage.store.outbox!(common.scope, (state) => {
					const entry: DeliveryWrite = {
						id: 'sent',
						name: 'rows:write',
						args: '{}',
						fingerprint: 'rows\nwrite\nrows:write',
						createdAt: 1,
						collectionId: 'rows',
						targets: ['rows'],
						delivery: 'sent',
						sentBy: 'dead-owner',
					}
					state.entries.push(entry)
				})
				const boundary = clientBoundary(net.client)
				const release =
					'onUpdate' in boundary
						? boundary.onUpdate(
								query,
								{},
								() => {},
								() => {},
							)
						: () => {}
				net.open()
				net.transition(net.adds()[0]!.queryId, 'success', [
					{ _id: stale === 'positive' ? 'landed' : 'absent' },
				])
				net.disconnect()
				const rows = kitCollection({ ...common, client: net.client })
				try {
					await rows.preload()
					await new Promise((r) => setTimeout(r, 10))
					expect((await storage.store.outbox!(common.scope, (state) => state.entries)).length).toBe(
						1,
					)
					await net.reconnect()
					await new Promise((r) => setTimeout(r, 10))
					expect((await storage.store.outbox!(common.scope, (state) => state.entries)).length).toBe(
						1,
					)
					net.transition(net.adds()[0]!.queryId, 'success', [
						{ _id: stale === 'positive' ? 'absent-now' : 'landed' },
					])
					if (stale === 'negative')
						await expect.poll(() => rows.utils.getWriteState().pendingCount).toBe(0)
					else
						await expect
							.poll(
								() =>
									rows.utils.getWriteState().pending.filter((entry) => entry.status === 'uncertain')
										.length,
							)
							.toBe(1)
					expect(net.mutations()).toHaveLength(0)
				} finally {
					await rows.utils.close()
					release()
					await net.client.close()
					await storage.cleanup()
				}
			})

for (const sdk of ['simple', 'react'] as const) {
	for (const end of ['release', 'purge', 'newer-read'] as const)
		test(`${sdk}: ${end} cancels owner read without downgrading a newer live answer`, async () => {
			const net = nativeClient(sdk)
			const rows = kitCollection({ id: 'owner', scope: 'owner', client: net.client, query })
			void rows.preload().catch(() => {})
			net.open()
			const first = rows.utils.refresh().catch((error) => error)
			await new Promise<void>((r) => setImmediate(r))
			try {
				if (end === 'release') await rows.utils.release()
				else if (end === 'purge') await rows.utils.purge()
				else {
					const second = rows.utils.refresh()
					net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'new' }])
					await second
					await new Promise<void>((r) => setImmediate(r))
					expect(rows.utils.getState().status).toBe('live')
					expect(rows.toArray.map((row) => row._id)).toEqual(['new'])
				}
				expect(await first).toBeInstanceOf(LocalClientError)
			} finally {
				await rows.utils.close()
				await net.client.close()
			}
		})
	test(`${sdk}: repeated offline owner teardown leaves no queries to restore`, async () => {
		const net = nativeClient(sdk)
		const boundary = clientBoundary(net.client)
		const release =
			'onUpdate' in boundary
				? boundary.onUpdate(makeFunctionReference<'query'>('rows:sentinel'), {}, () => {})
				: () => {}
		try {
			for (let lifetime = 0; lifetime < 3; lifetime++) {
				const rows = kitCollection({
					id: `offline-${lifetime}`,
					scope: `offline-${lifetime}`,
					client: net.client,
					query: makeFunctionReference<'query'>(`rows:offline${lifetime}`),
				})
				void rows.preload().catch(() => {})
				if (!lifetime) net.open()
				await expect.poll(() => net.adds().length).toBe(2)
				net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'sentinel' }])
				net.disconnect()
				const refresh = rows.utils.refresh().catch((error) => error)
				await rows.utils.close()
				expect(await refresh).toBeInstanceOf(LocalClientError)
				await net.reconnect()
				expect(net.adds()).toHaveLength(1)
				net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'sentinel' }])
			}
		} finally {
			release()
			await net.client.close()
		}
	})
}

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: unobserved cached failure waits for new value`, async () => {
		const net = nativeClient(sdk),
			raw = net.client
		const release =
			'onUpdate' in raw
				? raw.onUpdate(
						query,
						{},
						() => {},
						() => {},
					)
				: raw.watchQuery(query, {}).onUpdate(() => {})
		net.open()
		net.transition(net.adds()[0]!.queryId, 'failure')
		await new Promise<void>((r) => setImmediate(r))
		let settled = false
		const result = clientBoundary(raw).query!(query, {}).then(
			() => {
				settled = true
			},
			() => {
				settled = true
			},
		)
		try {
			await new Promise((r) => setTimeout(r, 5))
			expect(settled).toBe(false)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'new' }])
			await result
		} finally {
			release()
			await raw.close()
		}
	})

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		test(`${kind}: ${sdk} live QueryFailed clears rows after connected cached refresh`, async () => {
			const storage = await testStorage(kind),
				net = nativeClient(sdk)
			const rows = kitCollection({
				id: 'rows',
				scope: 'later-refusal',
				query,
				client: net.client,
				adapter: storage.store,
			})
			void rows.preload().catch(() => {})
			net.open()
			try {
				await expect.poll(() => net.adds().length).toBe(1)
				const id = net.adds()[0]!.queryId
				net.transition(id, 'success', [{ _id: 'old' }])
				await rows.utils.awaitSync()
				await rows.utils.refresh()
				expect(rows.toArray.map((row) => row._id)).toEqual(['old'])
				net.transition(id, 'failure')
				await expect.poll(() => rows.toArray.length).toBe(0)
				await expect
					.poll(() => storage.store.entries('later-refusal').then((entries) => entries.length))
					.toBe(0)
			} finally {
				await rows.utils.close()
				await net.client.close()
				await storage.cleanup()
			}
		})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: unobserved cached bigint failure waits for new value`, async () => {
		const net = nativeClient(sdk),
			raw = net.client
		const release =
			'onUpdate' in raw
				? raw.onUpdate(
						query,
						{},
						() => {},
						() => {},
					)
				: raw.watchQuery(query, {}).onUpdate(() => {})
		net.open()
		net.transition(net.adds()[0]!.queryId, 'failure', [], { counter: 1n })
		await new Promise<void>((r) => setImmediate(r))
		let settled = false
		const result = clientBoundary(raw).query!(query, {}).then(
			() => {
				settled = true
			},
			() => {
				settled = true
			},
		)
		try {
			await new Promise((r) => setTimeout(r, 5))
			expect(settled).toBe(false)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'new' }])
			await result
		} finally {
			release()
			await raw.close()
		}
	})
