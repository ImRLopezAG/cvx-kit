// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import type { SyncPersistence } from '../src/sync/persistence'

type Row = { _id: string; text: string }
const list = makeFunctionReference<'query', {}, Row[]>('preparation:list')
const object = makeFunctionReference<'query', {}, Row | null>('preparation:object')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('preparation:pages')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const microtasks = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

// Pairwise: every result shape meets both registry modes, both shells and both SDKs.
for (const [sdk, resultKind, registered, shell] of [
	['simple', 'array', false, 'mounted'],
	['react', 'array', true, 'remounted'],
	['react', 'object', true, 'mounted'],
	['simple', 'object', false, 'remounted'],
	['react', 'page', false, 'remounted'],
	['simple', 'page', true, 'mounted'],
] as const)
	test(`${sdk} ${resultKind} registry=${registered} ${shell} warm same-scope status never returns to loading`, async () => {
		const net = nativeClient(sdk)
		const storage = memoryAdapter()
		const registry = registered
			? openedScopeRegistry({ adapter: storage, deployment: 'preparation' })
			: undefined
		await registry?.activate('A')
		const name =
			resultKind === 'page'
				? 'preparation:pages'
				: resultKind === 'object'
					? 'preparation:object'
					: 'preparation:list'
		const sourceQueryId = () =>
			net.adds().findLast((add) => 'udfPath' in add && add.udfPath === name)!.queryId
		const saved = [{ _id: 'saved', text: 'saved' }]
		await storage.write(
			'A',
			JSON.stringify([
				1,
				'A',
				'collection',
				name,
				'rows',
				resultKind === 'page' ? 2 : null,
				'',
				'{}',
				true,
			]),
			JSON.stringify(
				resultKind === 'page'
					? {
							version: 2,
							pages: [{ cursor: null, rows: saved, continueCursor: '', isDone: true }],
						}
					: saved,
			),
		)
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let releaseRead!: () => void
		const readGate = new Promise<void>((resolve) => {
			releaseRead = resolve
		})
		let snapshotReads = 0
		const driver = registry?.adapter ?? storage
		const adapter: SyncPersistence = {
			...driver,
			async read(scope, key) {
				if (key.includes(name) && snapshotReads++ > 0) await readGate
				return driver.read(scope, key)
			},
		}
		let preparing = false
		const kit = createKit({
			client: net.client,
			adapter,
			scope: null,
			beforeScope: async (scope, { confirmed }) => {
				if (!confirmed) return
				preparing = true
				await gate
				await registry?.purgeOtherScopes({ keep: scope })
				await registry?.activate(scope)
			},
		})
		// The host sets its saved scope during the first render, before consuming rows.
		const opening = kit.setScope('A')
		await opening
		const identity = kit.collection({
			id: 'identity',
			query: makeFunctionReference<'query', {}, Row[]>('preparation:identity'),
		})
		void identity.preload().catch(() => {})
		await tick()
		net.open()
		net.client.setAuth(
			async () => 'token-A',
			() => {},
		)
		await tick()
		net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'identity', text: 'A' }])
		await expect.poll(() => preparing).toBe(true)
		const rows =
			resultKind === 'page'
				? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
				: resultKind === 'object'
					? kit.collection({ id: 'rows', query: object })
					: kit.collection({ id: 'rows', query: list })
		const frames: { event: string; status: string; rows: string[] }[] = []
		let seenSaved = false
		const record = (event: string) => {
			const ids = rows.toArray.map((row) => row._id)
			seenSaved ||= ids.includes('saved')
			if (seenSaved) frames.push({ event, status: rows.utils.getState().status, rows: ids })
		}
		const offState = rows.utils.subscribeState(() => record('state'))
		const offRows = rows.subscribeChanges(() => record('rows'))
		let projected = createLiveQueryCollection((q) => q.from({ row: rows }))
		const projectionFrames: string[][] = []
		const observeProjection = () => {
			if (seenSaved) projectionFrames.push(projected.toArray.map((row) => row._id))
		}
		let offProjection = projected.subscribeChanges(observeProjection)
		try {
			void rows.preload().catch(() => {})
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['saved'])
			await expect.poll(() => projected.toArray.map((row) => row._id)).toEqual(['saved'])
			record('saved')
			if (shell === 'remounted') {
				offProjection.unsubscribe()
				await projected.cleanup()
				projected = createLiveQueryCollection((q) => q.from({ row: rows }))
				offProjection = projected.subscribeChanges(observeProjection)
				await expect.poll(() => projected.toArray.map((row) => row._id)).toEqual(['saved'])
			}
			const value = { _id: 'live', text: 'current' }
			const answer =
				resultKind === 'page'
					? { page: [value], continueCursor: '', isDone: true }
					: resultKind === 'object'
						? value
						: [value]
			expect(rows.utils.getState().status).toBe('historical')
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
			await expect.poll(() => preparing).toBe(true)
			record('confirming')
			release()
			const confirmation = kit.setScope('A')
			await tick()
			record('reopened')
			expect.soft(rows.utils.getState().status).toBe('historical')
			releaseRead()
			net.transition(sourceQueryId(), 'success', answer)
			await confirmation
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			await expect.poll(() => projected.toArray.map((row) => row._id)).toEqual(['live'])
			await kit.setScope('A')
			const refreshing = rows.utils.refresh()
			void refreshing.catch(() => {})
			await tick()
			net.transition(sourceQueryId(), 'success', answer)
			await refreshing
			record('refreshed')
			expect
				.soft(frames.filter((frame) => frame.status === 'loading' && frame.rows.length > 0))
				.toEqual([])
			expect.soft(frames.filter((frame) => frame.rows.length === 0)).toEqual([])
			expect.soft(projectionFrames.filter((frame) => frame.length === 0)).toEqual([])
			expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
			expect(net.mutations()).toHaveLength(0)
		} finally {
			releaseRead()
			release()
			offState()
			offRows.unsubscribe()
			offProjection.unsubscribe()
			await projected.cleanup()
			await kit.close().catch(() => {})
			await net.client.close()
			registry?.close()
		}
	})

// Each case below runs on one SDK; the SDKs alternate across result shapes.
const other = (sdk: 'simple' | 'react') => (sdk === 'simple' ? 'react' : 'simple')
for (const sdk of ['simple'] as const) {
	test(`${sdk} notes-firstbatch registers after first setScope before preparation releases`, async () => {
		const net = nativeClient(sdk)
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let preparing = false
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: null,
			beforeScope: () => {
				preparing = true
				return gate
			},
		})
		const opening = kit.setScope('A')
		void opening.catch(() => {})
		const rows = kit.collection({ id: 'notes-firstbatch', query: pages, pageSize: 2 })
		try {
			void rows.preload().catch(() => {})
			await expect.poll(() => preparing).toBe(true)
			net.open()
			expect(net.adds()).toHaveLength(1)
			expect(net.adds()[0]!.args[0]!.paginationOpts!.numItems).toBe(2)
		} finally {
			release()
			await opening.catch(() => {})
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
	for (const [index, resultKind] of (['array', 'object', 'page'] as const).entries())
		for (const empty of [false, true])
			test(`${(index + Number(empty)) % 2 ? other(sdk) : sdk} ${resultKind} empty=${empty} confirmation cannot restore saved rows over a live answer`, async () => {
				const net = nativeClient((index + Number(empty)) % 2 ? other(sdk) : sdk),
					adapter = memoryAdapter()
				const name =
					resultKind === 'page'
						? 'preparation:pages'
						: resultKind === 'object'
							? 'preparation:object'
							: 'preparation:list'
				const saved = [{ _id: 'saved', text: 'saved' }]
				await adapter.write(
					'A',
					JSON.stringify([
						1,
						'A',
						'collection',
						name,
						'rows',
						resultKind === 'page' ? 2 : null,
						'',
						'{}',
						true,
					]),
					JSON.stringify(
						resultKind === 'page'
							? {
									version: 2,
									pages: [{ cursor: null, rows: saved, continueCursor: '', isDone: true }],
								}
							: saved,
					),
				)
				let release!: () => void,
					activate!: () => void,
					refreshing = false
				const refresh = new Promise<string>((resolve) => {
					release = () => resolve('token-refreshed')
				})
				const preparation = new Promise<void>((resolve) => {
					activate = resolve
				})
				const kit = createKit({
					client: net.client,
					adapter,
					scope: 'A',
					beforeScope: (_scope, { confirmed }) => (confirmed ? preparation : undefined),
				})
				const rows =
					resultKind === 'page'
						? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
						: resultKind === 'object'
							? kit.collection({ id: 'rows', query: object })
							: kit.collection({ id: 'rows', query: list })
				const frames: string[][] = []
				const off = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
				try {
					void rows.preload().catch(() => {})
					await expect.poll(() => rows.utils.getState().status).toBe('historical')
					net.open()
					net.client.setAuth(
						async ({ forceRefreshToken }) => {
							if (forceRefreshToken) {
								refreshing = true
								return refresh
							}
							return 'token'
						},
						() => {},
					)
					await tick()
					const value = { _id: 'current', text: 'current' }
					const expected = empty ? [] : ['current']
					net.transition(
						net.adds().at(-1)!.queryId,
						'success',
						resultKind === 'page'
							? { page: empty ? [] : [value], continueCursor: '', isDone: true }
							: resultKind === 'object'
								? empty
									? null
									: value
								: empty
									? []
									: [value],
					)
					await microtasks()
					expect(rows.toArray.map((row) => row._id)).toEqual(expected)
					expect(refreshing).toBe(true)
					frames.length = 0
					release()
					await tick()
					activate()
					await kit.setScope('A')
					await tick()
					expect(rows.toArray.map((row) => row._id)).toEqual(expected)
					expect(frames.every((frame) => !frame.includes('saved'))).toBe(true)
					expect(rows.utils.getState().status).toBe('live')
				} finally {
					release()
					activate()
					off.unsubscribe()
					await kit.close().catch(() => {})
					await net.client.close()
				}
			})
	// Paged snapshots restore through pages.ts; array and object share the list path.
	for (const [index, [resultKind, order]] of (
		[
			['array', 'saved-first'],
			['page', 'saved-first'],
			['object', 'live-first'],
			['page', 'live-first'],
			['array', 'anonymous-first'],
			['page', 'anonymous-first'],
		] as const
	).entries())
		test(`${index % 2 ? other(sdk) : sdk} ${resultKind} ${order} read-only saved display does not wait for outbox storage`, async () => {
			const net = nativeClient(index % 2 ? other(sdk) : sdk),
				storage = memoryAdapter()
			let releaseOutbox!: () => void, releaseRead!: () => void
			const outboxGate = new Promise<void>((resolve) => {
				releaseOutbox = resolve
			})
			const readGate = new Promise<void>((resolve) => {
				releaseRead = resolve
			})
			const name =
				resultKind === 'page'
					? 'preparation:pages'
					: resultKind === 'object'
						? 'preparation:object'
						: 'preparation:list'
			const key = JSON.stringify([
				1,
				'A',
				'collection',
				name,
				'rows',
				resultKind === 'page' ? 2 : null,
				'',
				'{}',
				true,
			])
			const saved = [{ _id: 'saved', text: 'saved' }]
			await storage.write(
				'A',
				key,
				JSON.stringify(
					resultKind === 'page'
						? {
								version: 2,
								pages: [{ cursor: null, rows: saved, continueCursor: '', isDone: true }],
							}
						: saved,
				),
			)
			let read = false
			const adapter: SyncPersistence = {
				...storage,
				read: async (...args: Parameters<typeof storage.read>) => {
					read = true
					await readGate
					return storage.read(...args)
				},
				async outbox(scope, change, select) {
					await outboxGate
					return storage.outbox!(scope, change, select)
				},
			}
			const kit = createKit({ client: net.client, adapter, scope: 'A' })
			const rows =
				resultKind === 'page'
					? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
					: resultKind === 'object'
						? kit.collection({ id: 'rows', query: object })
						: kit.collection({ id: 'rows', query: list })
			const projected = createLiveQueryCollection((q) => q.from({ row: rows }))
			const subscription = projected.subscribeChanges(() => {})
			const frames: string[][] = []
			const off = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
			try {
				void rows.preload().catch(() => {})
				await expect.poll(() => read).toBe(true)
				if (order === 'saved-first') {
					releaseRead()
					await microtasks()
					// No declarations can predict here; a pending outbox cannot hide a readable snapshot.
					expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved'])
					expect.soft(frames).toContainEqual(['saved'])
					expect.soft(projected.toArray.map((row) => row._id)).toEqual(['saved'])
					expect.soft(rows.utils.getState().status).toBe('historical')
				}
				net.open()
				if (order !== 'anonymous-first') {
					net.client.setAuth(
						async () => 'token',
						() => {},
					)
					await tick()
				}
				net.transition(
					net.adds().at(-1)!.queryId,
					'success',
					resultKind === 'page'
						? { page: [], continueCursor: '', isDone: true }
						: resultKind === 'object'
							? null
							: [],
				)
				await microtasks()
				frames.length = 0
				releaseRead()
				await microtasks()
				if (order === 'anonymous-first') {
					expect.soft(frames).toContainEqual(['saved'])
					expect.soft(projected.toArray.map((row) => row._id)).toEqual(['saved'])
					expect.soft(rows.utils.getState().status).toBe('historical')
					releaseOutbox()
					await microtasks()
					expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved'])
					expect.soft(rows.utils.getState().status).toBe('historical')
				} else {
					expect.soft(rows.toArray).toEqual([])
					expect.soft(projected.toArray).toEqual([])
					expect.soft(rows.utils.getState().status).toBe('live')
					expect.soft(frames.some((frame) => frame.includes('saved'))).toBe(false)
				}
				expect(net.mutations()).toHaveLength(0)
			} finally {
				releaseRead()
				releaseOutbox()
				off.unsubscribe()
				subscription.unsubscribe()
				await projected.cleanup()
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
	test(`${other(sdk)} consumed pagination registers before provisional preparation completes`, async () => {
		const net = nativeClient(other(sdk))
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'A',
			beforeScope: () => gate,
		})
		const rows = kit.collection({ id: 'pages', query: pages, pageSize: 2 })
		try {
			void rows.preload().catch(() => {})
			net.open()
			expect(net.adds()).toHaveLength(1)
			expect(net.adds()[0]!.args[0]!.paginationOpts!.numItems).toBe(2)
		} finally {
			release()
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
	for (const [index, resultKind] of (['array', 'object', 'page'] as const).entries())
		test(`${index % 2 ? other(sdk) : sdk} ${resultKind} current SDK rows reach source and projection during confirmed preparation`, async () => {
			const net = nativeClient(index % 2 ? other(sdk) : sdk),
				adapter = memoryAdapter()
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let preparing = false
			const kit = createKit({
				client: net.client,
				adapter,
				scope: 'A',
				beforeScope: (_scope, { confirmed }) => {
					if (confirmed) {
						preparing = true
						return gate
					}
				},
			})
			const rows =
				resultKind === 'page'
					? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
					: resultKind === 'object'
						? kit.collection({ id: 'rows', query: object })
						: kit.collection({ id: 'rows', query: list })
			const projected = createLiveQueryCollection((q) => q.from({ row: rows }))
			const subscription = projected.subscribeChanges(() => {})
			try {
				void rows.preload().catch(() => {})
				await tick()
				net.open()
				net.client.setAuth(
					async () => 'token',
					() => {},
				)
				await tick()
				const value = { _id: 'live', text: 'current' }
				net.transition(
					net.adds().at(-1)!.queryId,
					'success',
					resultKind === 'page'
						? { page: [value], continueCursor: '', isDone: true }
						: resultKind === 'object'
							? value
							: [value],
				)
				await microtasks()
				expect(preparing).toBe(true)
				expect.soft(rows.toArray.map(({ _id, text }) => ({ _id, text }))).toEqual([value])
				expect.soft(projected.toArray.map(({ _id, text }) => ({ _id, text }))).toEqual([value])
				expect.soft(rows.utils.getState().status).toBe('live')
				expect(await adapter.entries('A')).toEqual([])
				expect(net.mutations()).toHaveLength(0)
			} finally {
				release()
				subscription.unsubscribe()
				await projected.cleanup()
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
}

for (const sdk of ['react'] as const)
	test(`${sdk} mutation without optimistic prediction does not hold saved publication for outbox`, async () => {
		const net = nativeClient(sdk),
			storage = memoryAdapter()
		await storage.write(
			'A',
			JSON.stringify([1, 'A', 'collection', 'preparation:list', 'rows', null, '', '{}', true]),
			JSON.stringify([{ _id: 'saved', text: 'saved' }]),
		)
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const adapter: SyncPersistence = {
			...storage,
			async outbox(scope, change, select) {
				await gate
				return storage.outbox!(scope, change, select)
			},
		}
		const kit = createKit({ client: net.client, adapter, scope: 'A' })
		const rows = kit.collection({
			id: 'rows',
			query: list,
			mutations: {
				rename: makeFunctionReference<'mutation', { text: string }, null>('preparation:rename'),
			},
		})
		const frames: string[][] = []
		const source = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
		const projected = createLiveQueryCollection((q) =>
			q.from({ row: rows }).select(({ row }) => ({ ...row })),
		)
		const dependent = projected.subscribeChanges(() => {})
		try {
			void rows.preload().catch(() => {})
			await expect.poll(() => frames.some((frame) => frame.includes('saved'))).toBe(true)
			await expect.poll(() => projected.toArray.map((row) => row._id)).toEqual(['saved'])
			expect(rows.utils.getState().status).toBe('historical')
			expect(net.mutations()).toEqual([])
		} finally {
			release()
			source.unsubscribe()
			dependent.unsubscribe()
			await projected.cleanup()
			await kit.close().catch(() => {})
			const closing = net.client.close()
			try {
				net.open()
			} catch {}
			await closing
		}
	})
