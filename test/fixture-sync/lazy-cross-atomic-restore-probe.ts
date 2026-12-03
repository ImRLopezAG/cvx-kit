import { createLiveQueryCollection } from '@tanstack/db'
import assert from 'node:assert/strict'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../../src/sync'
import { nativeClient } from './native-client'
import { testStorage } from './stores'
import type { SyncPersistence } from '../../src/sync/persistence'
import { deliveryQueue, type DeliveryWrite } from '../../src/sync/delivery'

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
		assert.ok(Date.now() < deadline, 'bounded atomic restore condition timed out')
		await tick()
	}
}
export async function probeLazyCrossRestore(
	heldCreateKit: typeof createKit,
	sdk: 'simple' | 'react',
	resultKind: 'array' | 'object' | 'page',
	producerReady: boolean,
	kind: Parameters<typeof testStorage>[0],
	hold: () => () => void,
	terminal?: 'ack' | 'reject' | 'discard',
) {
	const storage = await testStorage(kind)
	const first = nativeClient(sdk)
	let restore = false,
		enteredOutbox = false
	let loaded!: () => void
	const outboxLoaded = new Promise<void>((resolve) => {
		loaded = resolve
	})
	const make = (net: ReturnType<typeof nativeClient>, factory = createKit) => {
		const adapter: SyncPersistence = {
			...storage.store,
			async read(scope, key) {
				if (restore) await outboxLoaded
				return storage.store.read(scope, key)
			},
			async outbox(scope, change, select) {
				if (restore) {
					enteredOutbox = true
				}
				const result = await storage.store.outbox!(scope, change, select)
				if (restore) loaded()
				return result
			},
		}

		const kit = factory({ client: net.client, adapter, scope: 'A' })
		const rows =
			resultKind === 'page'
				? kit.collection({ id: 'rows', query: pages, pageSize: 2 })
				: resultKind === 'object'
					? kit.collection({ id: 'rows', query: object })
					: kit.collection({ id: 'rows', query: list })
		const primary = kit.collection({
			id: 'commands',
			query: list,
			mutations: {
				rename: {
					mutation: rename,
					optimistic: (args, tx) => {
						tx.in(rows).update('one', (row) => {
							row.name = args.name
						})
					},
				},
			},
		})
		return { kit, rows, primary }
	}
	const cold = make(first)
	let warm: ReturnType<typeof make> | undefined
	let next: ReturnType<typeof nativeClient> | undefined
	let dependent: { cleanup(): Promise<void> } | undefined
	const stops: (() => void)[] = []
	let peer: ReturnType<typeof deliveryQueue> | undefined
	try {
		void cold.rows.preload().catch(() => {})
		if (producerReady) void cold.primary.preload().catch(() => {})
		await tick()
		first.open()
		await until(() => first.adds().length > 0)
		first.client.setAuth(
			async () => 'token-A',
			() => {},
		)
		await tick()
		const saved = { _id: 'one', name: 'saved' }
		for (const add of first.adds()) {
			first.transition(
				add.queryId,
				'success',
				'udfPath' in add && add.udfPath === 'atomic:pages'
					? { page: [saved], continueCursor: '', isDone: true }
					: 'udfPath' in add && add.udfPath === 'atomic:object'
						? saved
						: [saved],
			)
		}
		await cold.rows.utils.awaitSync()
		if (producerReady) await cold.primary.utils.awaitSync()
		first.disconnect()
		const reply = cold.primary.mutations.rename({ name: 'unsent' })
		void reply.catch(() => {})
		await reply.stored
		const admittedTargets = await storage.store.outbox!('A', (state) => {
			const entry = state.entries[0]
			if (!('targets' in entry) || !Array.isArray(entry.targets))
				throw new Error('Durable delivery entry must contain its captured targets')
			return [...entry.targets]
		})
		assert.deepEqual(admittedTargets, producerReady ? ['commands', 'rows'] : ['commands'])
		await until(() => cold.rows.toArray[0]?.name === 'unsent')
		let terminalEntry: DeliveryWrite | undefined
		if (terminal) {
			const second = cold.primary.mutations.rename({ name: 'settled' })
			void second.catch(() => {})
			await second.stored
			await until(() => cold.rows.toArray[0]?.name === 'settled')
			// SAFETY: the last entry is the delivery write just admitted through rename.stored.
			terminalEntry = await storage.store.outbox!(
				'A',
				(state) => structuredClone(state.entries.at(-1)) as DeliveryWrite,
			)
		} else {
			await cold.kit.close()
			await storage.reopen()
		}
		restore = true
		next = nativeClient(sdk)
		const releaseEngine = hold()
		warm = make(next, heldCreateKit)
		const rows = warm.rows
		const frames: { seam: string; names: string[] }[] = []
		const record = (seam: string, values = rows.toArray) => {
			if (values.length) frames.push({ seam, names: values.map((row) => row.name) })
		}
		const source = rows.subscribeChanges(() => record('source'))
		stops.push(() => source.unsubscribe())
		stops.push(rows.utils.subscribeState(() => record('state')))
		const live = createLiveQueryCollection((q) =>
			q.from({ row: rows }).select(({ row }) => ({ ...row })),
		)
		dependent = live
		const changes = live.subscribeChanges(() => record('dependent', live.toArray))
		stops.push(() => changes.unsubscribe())
		const ready = rows.preload()
		for (let turn = 0; turn < 20; turn++) await tick()
		assert.deepEqual(rows.toArray, [], 'held shell cannot publish saved target')
		assert.equal(frames.length, 0, 'held subscribers cannot see saved target')
		if (terminalEntry) {
			if (terminal === 'discard') await cold.rows.utils.discardWrite(terminalEntry.id)
			else {
				// Exercise peer settlement for legacy durable records without issuer ownership.
				await storage.store.outbox!('A', (s) => {
					const entry = s.entries.find((e) => e.id === terminalEntry!.id)!
					Reflect.deleteProperty(entry, 'issuedBy')
				})
				peer = deliveryQueue({
					storage: {
						...storage.store,
						outbox: (scope, change) =>
							storage.store.outbox!(scope, change, { ids: [terminalEntry!.id], failed: true }),
					},
					scope: 'A',
					online: () => true,
					ledger: (action) => action(),
					retryMs: 100000,
					execute: async () => {
						if (terminal === 'reject') throw new Error('peer rejected')
						return null
					},
				})
				peer.register(terminalEntry.fingerprint, {
					targets: new Set(['commands']),
					activate: (_args, _id, answer) => answer(),
					landed: async () => false,
					confirmed() {},
				})
				await peer.flush()
			}
			assert.equal(await storage.store.outbox!('A', (state) => state.entries.length), 1)
		}
		releaseEngine()
		await until(() => enteredOutbox)
		await ready
		await live.preload()
		assert.deepEqual(
			frames.filter((frame) => frame.names.includes('saved')),
			[],
			'no restored subscriber may see the unpredicted saved target',
		)
		await until(() => live.toArray[0]?.name === 'unsent')
		assert.ok(frames.some((frame) => frame.seam === 'source'))
		assert.ok(frames.some((frame) => frame.seam === 'dependent'))
		assert.deepEqual(
			frames.filter((frame) => frame.names.includes('saved')),
			[],
		)
		assert.equal(rows.utils.getState().status, 'historical')
		assert.equal(rows.utils.getWriteState().pendingCount, 1)
		assert.ok(frames.every((frame) => !frame.names.includes('settled')))
		assert.deepEqual(next.mutations(), [])
	} finally {
		for (const stop of stops) stop()
		await dependent?.cleanup()
		await warm?.kit.close().catch((cause) => {
			if (!terminal) throw cause
		})
		await peer?.close()
		if (next) {
			const closing = next.client.close()
			try {
				next.open()
			} catch {}
			await closing
		}
		await cold.kit.close().catch((cause) => {
			if (!terminal) throw cause
		})
		const closing = first.client.close()
		try {
			first.open()
		} catch {}
		await closing
		await storage.cleanup()
	}
}
