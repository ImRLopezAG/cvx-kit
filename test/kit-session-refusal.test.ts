// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type FunctionReturnType } from 'convex/server'
import { ConvexError } from 'convex/values'
import { kitCollection, type KitClient } from '../src/sync'
import { deliveryQueue, type DeliveryWrite } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('rows:list')
const mutation = makeFunctionReference<'mutation', {}, null>('rows:write')
// The refusal and session-hold decisions are the kit's; each row runs on one adapter, rotated.
// The hold persistence and legacy-hold migration tests below stay on every adapter.
for (const [kind, timing] of [
	['memory', 'before first rows'],
	['node', 'before prediction'],
	['indexeddb', 'after prediction'],
] as const)
	test(`${kind}: refusal ${timing} skips only its prediction and write sends`, async () => {
		const storage = await testStorage(kind)
		const listeners: {
			yes: (rows: { _id: string; name: string }[]) => void
			no: (error: Error) => void
		}[] = []
		let calls = 0
		let answer!: () => void
		const client: KitClient = {
			onUpdate(_r, _a, yes, no) {
				listeners.push({ yes, no: no! })
				return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
			},
			query: async (ref) => {
				// SAFETY: both registered fixture queries return this exact row shape.
				return [{ _id: 'one', name: 'server' }] as FunctionReturnType<typeof ref>
			},
			mutation: async (ref) => {
				calls++
				await new Promise<void>((r) => {
					answer = r
				})
				// SAFETY: the sole registered fixture mutation returns null.
				return null as FunctionReturnType<typeof ref>
			},
		}
		const other = kitCollection({
			id: 'other',
			scope: 'session',
			client,
			adapter: storage.store,
			query: makeFunctionReference<'query', {}, { _id: string; name: string }[]>('rows:other'),
		})
		const source = kitCollection({
			id: 'source',
			scope: 'session',
			client,
			adapter: storage.store,
			query,
			mutations: {
				write: {
					mutation,
					optimistic(_args, tx) {
						tx.update('one', (row) => {
							row.name = 'hidden'
						})
						tx.in(other).update('one', (row) => {
							row.name = 'predicted'
						})
					},
				},
			},
		})
		try {
			void other.preload()
			void source.preload()
			listeners[0]!.yes([{ _id: 'one', name: 'original' }])
			if (timing !== 'before first rows') {
				listeners[1]!.yes([{ _id: 'one', name: 'original' }])
				await source.utils.awaitSync()
			}
			await other.utils.awaitSync()
			if (timing !== 'after prediction') listeners[1]!.no(new ConvexError({ code: 'FORBIDDEN' }))
			const write = source.mutations.write()
			void write.catch(() => {})
			await expect.poll(() => calls).toBe(1)
			if (timing === 'after prediction') listeners[1]!.no(new ConvexError({ code: 'FORBIDDEN' }))
			expect(source.toArray).toEqual([])
			expect(other.toArray[0]?.name).toBe('predicted')
			expect(source.utils.getWriteState().held).toBe(false)
			expect(source.utils.getWriteState().predictionErrors).toEqual([])
			answer()
			await write
		} finally {
			await source.utils.close()
			await storage.cleanup()
		}
	})
// FORBIDDEN stands for every application code (VALIDATION, BUSINESS, ...): one non-session path.
for (const [kind, code] of [
	['expo', 'FORBIDDEN'],
	['memory', 'SESSION_EXPIRED'],
	['node', 'UNAUTHENTICATED'],
	['indexeddb', 'AUTH_OVERRIDE'],
] as const)
	test(`${kind}: mutation ${code} only holds when host classifies session refusal`, async () => {
		const storage = await testStorage(kind)
		let calls = 0
		const client: KitClient = {
			onUpdate(_r, _a, yes) {
				queueMicrotask(() => yes([]))
				return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
			},
			mutation: async () => {
				calls++
				throw new ConvexError({ code: code === 'AUTH_OVERRIDE' ? 'UNAUTHENTICATED' : code })
			},
		}
		const c = kitCollection({
			id: 'source',
			scope: code,
			client,
			adapter: storage.store,
			query,
			isSessionRefusal:
				code === 'SESSION_EXPIRED'
					? () => true
					: code === 'AUTH_OVERRIDE'
						? () => false
						: undefined,
			mutations: { write: mutation },
		})
		try {
			await expect(c.mutations.write()).rejects.toThrow()
			await expect.poll(() => c.utils.getWriteState().failed.length).toBe(1)
			expect(c.utils.getWriteState().held).toBe(
				code === 'SESSION_EXPIRED' || code === 'UNAUTHENTICATED',
			)
			const saved = await storage.store.outbox!(code, (state) => state)
			if (code === 'SESSION_EXPIRED' || code === 'UNAUTHENTICATED')
				expect(saved.holdCause).toBe('mutation')
			else {
				await expect(c.mutations.write()).rejects.toThrow()
				expect(calls).toBe(2)
			}
		} finally {
			await c.utils.close()
			await storage.cleanup()
		}
	})
for (const kind of storageKinds) {
	test(`${kind}: a new manual hold survives restart until explicit resume`, async () => {
		const storage = await testStorage(kind)
		const open = () =>
			deliveryQueue({
				storage: storage.store,
				scope: 'manual',
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
			})
		let q = open()
		try {
			await q.prepare()
			q.hold()
			expect(q.state().holdCause).toBe('manual')
			await q.close()
			await storage.reopen()
			q = open()
			await q.prepare()
			expect(q.state().held).toBe(true)
			expect(q.state().holdCause).toBe('manual')
			await q.resume()
			expect((await storage.store.outbox!('manual', (state) => state)).holdCause).toBeUndefined()
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})
	for (const cause of [undefined, 'legacy', 'query', 'mutation', 'manual', 'retired'] as const)
		test(`${kind}: restart migrates ${cause ?? 'legacy'} hold without losing queued payload`, async () => {
			const storage = await testStorage(kind)
			const entry = {
				id: 'queued',
				name: 'rows:write',
				args: '{}',
				fingerprint: 'unregistered',
				createdAt: 1,
			}
			await storage.store.outbox!('migration', (state) => {
				state.held = true
				state.holdCause = cause
				state.entries.push(entry)
			})
			await storage.reopen()
			const q = deliveryQueue({
				storage: storage.store,
				scope: 'migration',
				online: () => false,
				execute: async () => null,
				ledger: (f) => f(),
			})
			try {
				await q.prepare()
				const saved = await storage.store.outbox!('migration', (state) => state)
				expect(saved.held).toBe(cause !== 'query')
				expect(saved.holdCause).toBe(cause === 'query' ? undefined : (cause ?? 'legacy'))
				expect(q.state().holdCause).toBe(saved.holdCause)
				expect(saved.entries).toEqual([entry])
				await q.close()
				await storage.reopen()
				expect((await storage.store.outbox!('migration', (state) => state)).held).toBe(saved.held)
			} finally {
				await q.close()
				await storage.cleanup()
			}
		})
	test(`${kind}: online legacy hold never sends before explicit resume`, async () => {
		const storage = await testStorage(kind)
		let calls = 0
		await storage.store.outbox!('legacy-online', (state) => {
			state.held = true
			const entry: DeliveryWrite = {
				id: 'draft',
				name: 'rows:write',
				args: '{}',
				fingerprint: 'write',
				createdAt: 1,
				collectionId: 'rows',
				targets: ['rows'],
				delivery: 'queued',
			}
			state.entries.push(entry)
		})
		await storage.reopen()
		const q = deliveryQueue({
			storage: storage.store,
			scope: 'legacy-online',
			online: () => true,
			execute: async () => {
				calls++
				return null
			},
			ledger: (f) => f(),
		})
		q.register('write', {
			targets: new Set(['rows']),
			activate: (_args, _id, answer) => answer(),
			landed: async () => false,
			confirmed() {},
		})
		try {
			await q.prepare()
			await q.flush()
			expect(calls).toBe(0)
			expect(q.state()).toMatchObject({ held: true, holdCause: 'legacy', pendingCount: 1 })
			await q.retry()
			expect(calls).toBe(0)
			await q.resume()
			await q.flush()
			expect(calls).toBe(1)
			expect(q.state()).toMatchObject({ held: false, holdCause: undefined, pendingCount: 0 })
			expect(
				await storage.store.outbox!('legacy-online', (state) => state.holdCause),
			).toBeUndefined()
		} finally {
			await q.close()
			await storage.cleanup()
		}
	})
}
