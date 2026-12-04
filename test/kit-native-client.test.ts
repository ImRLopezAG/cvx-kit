// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { clientBoundary, LocalClientError } from '../src/sync/client'
import { kitCollection } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.
import { storageKinds, testStorage } from './fixture-sync/stores'
import { restoreTransport } from './fixture-sync/restore'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:list')
for (const sdk of ['simple', 'react'] as const)
	for (const read of ['query', 'subscription'] as const)
		for (const outcome of ['failure', 'success', 'local-close'] as const)
			test(`${sdk}: close cancels pending native ${read} after ${outcome}`, async () => {
				const net = nativeClient(sdk),
					boundary = clientBoundary(net.client, false)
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
					expect(answer).toHaveProperty('error')
					if ('error' in answer) expect(answer.error).toBeInstanceOf(LocalClientError)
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
				const seed = kitCollection({ auth: false, ...common, client: seedNet.client })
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
					rows = kitCollection({ auth: false, ...common, client: net.client })
				const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
				const dependent = derived.subscribeChanges(() => {})
				try {
					await rows.preload()
					await derived.preload()
					expect(rows.toArray).toHaveLength(4)
					expect(derived.toArray).toHaveLength(4)
					net.open()
					// Recovery stays read-only until the native client has confirmed its identity/resync.
					// Answer the restored watches before expecting an uncertain-write fresh check.
					for (const add of net.adds()) {
						const opts = add.args[0]!.paginationOpts!
						const from = opts.cursor === null ? -1 : Number(opts.cursor)
						const page = seedNet.rows.filter(
							(row) =>
								row.value > from &&
								(opts.endCursor === undefined || row.value <= Number(opts.endCursor)),
						)
						net.transition(add.queryId, 'success', {
							page,
							continueCursor: opts.endCursor ?? String(page.at(-1)?.value ?? from),
							isDone: page.at(-1)?.value === 3,
						})
					}
					await expect
						.poll(() => net.adds().filter((add) => !('id' in add.args[0]!.paginationOpts!)).length)
						.toBe(1)
					const fresh = net.adds().find((add) => !('id' in add.args[0]!.paginationOpts!))!
					const removed = new Set(net.removes().map((remove) => remove.queryId))
					const active = net
						.adds()
						.filter((add) => add.queryId !== fresh.queryId && !removed.has(add.queryId))
					// Publication can finish after the saved intervals are installed. Only
					// an obsolete unbounded first watch must have been replaced.
					const obsolete = net.adds().filter((add) => {
						const opts = add.args[0]!.paginationOpts!
						return 'id' in opts && opts.cursor === null && opts.endCursor === undefined
					})
					expect(obsolete.every((add) => removed.has(add.queryId))).toBe(true)
					expect(active).toHaveLength(2)
					expect(active.every((add) => 'id' in add.args[0]!.paginationOpts!)).toBe(true)
					if (outcome === 'failure') net.transition(fresh.queryId, 'failure')
					await net.client.close()
					await expect.poll(() => rows.utils.getState().status).toBe('stale')
					expect(rows.toArray).toHaveLength(4)
					expect(derived.toArray).toHaveLength(4)
					await rows.utils.close()
					expect(await storage.store.entries(common.scope)).toHaveLength(1)
					await storage.reopen()
					const offlineNet = nativeClient(sdk)
					offlineNet.open()
					await offlineNet.client.close()
					const offline = kitCollection({
						auth: false,
						...common,
						adapter: storage.store,
						client: offlineNet.client,
					})
					const offlineDependent = createLiveQueryCollection((q) => q.from({ row: offline }))
					const offlineSubscription = offlineDependent.subscribeChanges(() => {})
					try {
						void offline.preload().catch(() => {})
						await expect.poll(() => offline.toArray.length).toBe(4)
						await new Promise<void>((resolve) => setImmediate(resolve))
						expect(offline.toArray).toHaveLength(4)
						await expect.poll(() => offlineDependent.toArray.length).toBe(4)
					} finally {
						offlineSubscription.unsubscribe()
						await offlineDependent.cleanup()
						await offline.utils.close()
					}
				} finally {
					dependent.unsubscribe()
					await derived.cleanup()
					await rows.utils.close()
					await net.client.close()
					await storage.cleanup()
				}
			})

for (const sdk of ['simple', 'react'] as const) {
	for (const kind of storageKinds)
		test(`${kind}: ${sdk} repeated unanswered refresh closes with shared SDK alive`, async () => {
			const storage = await testStorage(kind),
				net = nativeClient(sdk)
			try {
				for (let lifetime = 0; lifetime < 3; lifetime++) {
					const rows = kitCollection({
						auth: false,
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
				boundary = clientBoundary(net.client, false)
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
					auth: false,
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
				const boundary = clientBoundary(net.client, false)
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
				const rows = kitCollection({ auth: false, ...common, client: net.client })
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
			const rows = kitCollection({
				auth: false,
				id: 'owner',
				scope: 'owner',
				client: net.client,
				query,
			})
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
		const boundary = clientBoundary(net.client, false)
		const release =
			'onUpdate' in boundary
				? boundary.onUpdate(makeFunctionReference<'query'>('rows:sentinel'), {}, () => {})
				: () => {}
		try {
			for (let lifetime = 0; lifetime < 3; lifetime++) {
				const rows = kitCollection({
					auth: false,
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

for (const kind of storageKinds)
	for (const sdk of ['simple', 'react'] as const)
		test(`${kind}: ${sdk} live QueryFailed clears rows after connected cached refresh`, async () => {
			const storage = await testStorage(kind),
				net = nativeClient(sdk)
			const rows = kitCollection({
				auth: false,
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
	for (const paginated of [false, true])
		test(`${sdk}: close cancels answered refresh waiting for refusal metadata (pages ${paginated})`, async () => {
			const storage = await testStorage('memory'),
				net = nativeClient(sdk)
			let release!: () => void
			const held = new Promise<void>((resolve) => {
				release = resolve
			})
			const rows = kitCollection({
				auth: false,
				id: 'held-metadata',
				scope: 'A',
				client: net.client,
				query: makeFunctionReference<'query'>('rows:heldMetadata'),
				pageSize: paginated ? 1 : undefined,
				adapter: {
					...storage.store,
					async pending(scope) {
						await held
						return storage.store.pending(scope)
					},
				},
			})
			try {
				void rows.preload().catch(() => {})
				net.open()
				await new Promise((resolve) => setTimeout(resolve, 10))
				const reply = rows.utils.refresh()
				let outcome: 'pending' | 'resolved' | Error = 'pending'
				void reply.then(
					() => {
						outcome = 'resolved'
					},
					(cause) => {
						outcome = cause
					},
				)
				const add = net.adds()[0]!
				net.transition(
					add.queryId,
					'success',
					paginated
						? { page: [{ _id: 'answer' }], continueCursor: 'end', isDone: true }
						: [{ _id: 'answer' }],
				)
				await new Promise((resolve) => setTimeout(resolve, 20))
				expect(outcome).toBe('pending')
				void rows.utils.close()
				await expect.poll(() => outcome).toBeInstanceOf(LocalClientError)
			} finally {
				release()
				await rows.utils.close()
				await net.client.close()
				await storage.cleanup()
			}
		})
