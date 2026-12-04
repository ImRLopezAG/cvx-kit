// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, openedScopeRegistry, ScopeRetiredError, type KitClient } from '../src/sync'
import { bindScopePersistence } from '../src/sync/opened-scopes'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('epoch:rows')
const mutation = makeFunctionReference<'mutation', { value: string }, null>('epoch:write')
// A different tab's notification task has not run. Storage, rather than delivery timing,
// must reject every effect from the old lifetime.
test.each(storageKinds)(
	'%s fences a missed retirement inside durable transactions',
	async (kind) => {
		const f = await testStorage(kind)
		const channel = {
			publish() {},
			subscribe() {
				return () => {}
			},
		}
		const one = openedScopeRegistry({ adapter: f.store, deployment: 'test', channel })
		const two = openedScopeRegistry({ adapter: f.store, deployment: 'test', channel })
		await one.activate('A')
		const sent: unknown[] = []
		let receive!: (rows: { _id: string }[]) => void
		const client: KitClient = {
			onUpdate(_ref, _args, cb) {
				receive = cb
				queueMicrotask(() => cb([{ _id: 'old' }]))
				const stop = () => {}
				return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'old' }] })
			},
			async mutation(_ref, args) {
				sent.push(args)
				// SAFETY: this inert SDK fixture serves only the declared null-returning mutation.
				return null as never
			},
		}
		const kit = createKit({ client, adapter: one.adapter, scope: 'A', serverLedger: true })
		const rows = kit.collection({ id: 'rows', query, mutations: { write: { mutation } } })
		try {
			await rows.preload()
			await rows.utils.awaitSync()
			const old = bindScopePersistence(one.adapter, 'A')
			await old.pending('A')
			await two.purgeOtherScopes({ keep: 'B' })
			await two.activate('A')
			await two.adapter.write('A', 'new', 'NEW')
			const marker = (await f.store.mark('A', 'protected'))![0]!
			await expect(rows.mutations.write({ value: 'late-old' })).rejects.toThrow()
			await expect(old.write('A', 'late', 'OLD')).rejects.toBeInstanceOf(ScopeRetiredError)
			await expect(old.remove('A', 'new')).rejects.toBeInstanceOf(ScopeRetiredError)
			await expect(old.purge('A')).rejects.toBeInstanceOf(ScopeRetiredError)
			await expect(old.mark('A', null)).rejects.toBeInstanceOf(ScopeRetiredError)
			await expect(old.unmark('A', 'protected', marker.generation)).rejects.toBeInstanceOf(
				ScopeRetiredError,
			)
			await expect(old.read('A', 'new', { now: 99, ttlMs: 1 })).rejects.toBeInstanceOf(
				ScopeRetiredError,
			)
			await expect(
				old.outbox!('A', (s) => {
					s.entries = []
					s.engine = { clientId: 'foreign', next: 100 }
				}),
			).rejects.toBeInstanceOf(ScopeRetiredError)
			receive([{ _id: 'late-old-snapshot' }])
			await new Promise((r) => setTimeout(r, 20))
			expect(sent).toEqual([])
			expect(await f.store.read('A', 'new')).toBe('NEW')
			expect(await f.store.read('A', 'late')).toBeUndefined()
			expect(await f.store.pending('A')).toEqual(['protected'])
			expect((await f.store.entries('A')).map((e) => e.key)).toEqual(['new'])
			expect(await f.store.outbox!('A', (s) => s.entries)).toEqual([])
			expect(rows.utils.getState().status).toBe('closed')
		} finally {
			await kit.close().catch(() => {})
			one.close()
			two.close()
			await f.cleanup()
		}
	},
)
