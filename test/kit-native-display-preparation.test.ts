// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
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

for (const sdk of ['simple', 'react'] as const) {
	for (const resultKind of ['array', 'object', 'page'] as const)
		for (const empty of [false, true])
			test(`${sdk} ${resultKind} empty=${empty} confirmation cannot restore saved rows over a live answer`, async () => {
				const net = nativeClient(sdk),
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
	for (const resultKind of ['array', 'object', 'page'] as const)
		for (const order of ['saved-first', 'live-first', 'anonymous-first'] as const)
			test(`${sdk} ${resultKind} ${order} display does not wait for prediction storage`, async () => {
				const net = nativeClient(sdk),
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
						expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved'])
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
	test(`${sdk} consumed pagination registers before provisional preparation completes`, async () => {
		const net = nativeClient(sdk)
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
	for (const resultKind of ['array', 'object', 'page'] as const)
		test(`${sdk} ${resultKind} current SDK rows reach source and projection during confirmed preparation`, async () => {
			const net = nativeClient(sdk),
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
