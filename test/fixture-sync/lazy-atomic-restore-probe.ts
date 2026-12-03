import { createLiveQueryCollection } from '@tanstack/db'
import assert from 'node:assert/strict'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../../src/sync'
import { nativeClient } from './native-client'
import { storageKinds, testStorage } from './stores'

type Row = { _id: string; name: string }
const list = makeFunctionReference<'query', {}, Row[]>('atomic:list')
const object = makeFunctionReference<'query', {}, Row | null>('atomic:object')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('atomic:pages')
const rename = makeFunctionReference<'mutation', { name: string }, null>('atomic:rename')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

const until = async (predicate: () => boolean) => {
	const deadline = Date.now() + 3000
	while (!predicate()) {
		assert.ok(Date.now() < deadline, 'bounded subscriber condition timed out')
		await tick()
	}
}
export async function probeLazyAtomicRestore(
	heldCreateKit: typeof createKit,
	sdk: 'simple' | 'react',
	resultKind: 'array' | 'object' | 'page',
	hold: () => () => void,
) {
	for (const kind of storageKinds) {
		const storage = await testStorage(kind)
		const first = nativeClient(sdk)
		const make = (net: ReturnType<typeof nativeClient>, factory = createKit) => {
			const kit = factory({ client: net.client, adapter: storage.store, scope: 'A' })
			const mutations = {
				rename: {
					mutation: rename,
					optimistic: (
						args: { name: string },
						tx: { update(key: string, change: (row: Row) => void): void },
					) =>
						tx.update('one', (row) => {
							row.name = args.name
						}),
				},
			}
			const rows =
				resultKind === 'page'
					? kit.collection({ id: 'rows', query: pages, pageSize: 2, mutations })
					: resultKind === 'object'
						? kit.collection({ id: 'rows', query: object, mutations })
						: kit.collection({ id: 'rows', query: list, mutations })
			return { kit, rows }
		}
		const cold = make(first)
		let warm: ReturnType<typeof make> | undefined
		let next: ReturnType<typeof nativeClient> | undefined
		let dependent: { cleanup(): Promise<void> } | undefined
		const stops: (() => void)[] = []
		try {
			void cold.rows.preload().catch(() => {})
			await tick()
			first.open()
			await until(() => first.adds().length > 0)
			first.client.setAuth(
				async () => 'token-A',
				() => {},
			)
			await tick()
			const saved = { _id: 'one', name: 'saved' }
			first.transition(
				first.adds().at(-1)!.queryId,
				'success',
				resultKind === 'page'
					? { page: [saved], continueCursor: '', isDone: true }
					: resultKind === 'object'
						? saved
						: [saved],
			)
			await cold.rows.utils.awaitSync()
			first.disconnect()
			const reply = cold.rows.mutations.rename({ name: 'unsent' })
			void reply.catch(() => {})
			await reply.stored
			await until(() => cold.rows.toArray[0]?.name === 'unsent')
			await cold.kit.close()
			await storage.reopen()
			next = nativeClient(sdk)
			const release = hold()
			warm = make(next, heldCreateKit)
			const rows = warm.rows
			const frames: { seam: string; names: string[] }[] = []
			const record = (seam: string, values = rows.toArray) => {
				if (values.length) frames.push({ seam, names: values.map((row) => row.name) })
			}
			const getState = rows.utils.getState
			rows.utils.getState = () => {
				const state = getState()
				record('getState')
				return state
			}
			const source = rows.subscribeChanges(() => {
				rows.utils.getState()
				record('source')
			})
			stops.push(() => source.unsubscribe())
			stops.push(
				rows.utils.subscribeState(() => {
					rows.utils.getState()
					record('state')
				}),
			)
			const live = createLiveQueryCollection((q) =>
				q.from({ row: rows }).select(({ row }) => ({ ...row })),
			)
			dependent = live
			const changes = live.subscribeChanges(() => record('dependent', live.toArray))
			stops.push(() => changes.unsubscribe())
			const ready = rows.preload()
			for (let turn = 0; turn < 20; turn++) {
				await tick()
				rows.utils.getState()
			}
			assert.deepEqual(rows.toArray, [], `${kind}: held shell must not publish saved rows`)
			assert.deepEqual(live.toArray, [], `${kind}: held dependent must remain empty`)
			assert.equal(frames.length, 0, `${kind}: held subscribers must not see an unpredicted row`)
			release()
			await ready
			await live.preload()
			await until(() => live.toArray[0]?.name === 'unsent')
			assert.ok(frames.some((frame) => frame.seam === 'source'))
			assert.ok(frames.some((frame) => frame.seam === 'dependent'))
			assert.deepEqual(
				frames.filter((frame) => frame.names.some((name) => name !== 'unsent')),
				[],
			)
			assert.equal(rows.utils.getState().status, 'historical')
			assert.equal(rows.utils.getWriteState().pendingCount, 1)
			assert.deepEqual(next.mutations(), [])
		} finally {
			for (const stop of stops) stop()
			await dependent?.cleanup()
			await warm?.kit.close()
			if (next) {
				const closing = next.client.close()
				try {
					next.open()
				} catch {}
				await closing
			}
			await cold.kit.close()
			const closing = first.client.close()
			try {
				first.open()
			} catch {}
			await closing
			await storage.cleanup()
		}
	}
}
