// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter, type SyncPersistence } from '../src/sync'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { deferredPersistence } from '../src/sync/deferred-persistence'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.

const query = makeFunctionReference<'query', {}, { _id: string }[]>('owner:rows')
const write = makeFunctionReference<'mutation', {}, null>('owner:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const sdk of ['simple', 'react'] as const)
	for (const inflight of [false, true])
		test(`${sdk}: fresh adapter promise preserves ${inflight ? 'inflight native call' : 'queued caller'} on reopen`, async () => {
			const net = nativeClient(sdk),
				raw = memoryAdapter()
			const mutationCalls = vi.spyOn(net.client, 'mutation')
			const options = {
				client: net.client,
				scope: 'A',
				id: 'rows',
				query,
				mutations: { write },
				serverLedger: true,
				writes: { retryMs: 100000 },
			}
			const firstKit = createKit({ auth: false, ...options, adapter: Promise.resolve(raw) })
			const first = firstKit.collection({ id: 'rows', query, mutations: { write } })
			let reopened: typeof first | undefined
			try {
				void first.preload()
				await tick()
				net.open()
				await expect.poll(() => net.adds().length).toBe(1)
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				await first.preload()
				if (!inflight) net.disconnect()
				let result = 'pending'
				void first.mutations.write({}).then(
					() => {
						result = 'resolved'
					},
					(cause: Error) => {
						result = cause.message
					},
				)
				await expect.poll(async () => raw.outbox!('A', (state) => state.entries.length)).toBe(1)
				if (inflight) await expect.poll(() => net.mutations().length).toBe(1)
				// Scope detachment preserves callers; terminal standalone close does not.
				await firstKit.setScope(null)
				expect(result).toBe('pending')
				if (!inflight) await net.reconnect()
				reopened = kitCollection({ auth: false, ...options, adapter: Promise.resolve(raw) })
				void reopened.preload()
				await tick()
				await expect.poll(() => net.adds().length).toBeGreaterThan(0)
				net.transition(net.adds().at(-1)!.queryId, 'success', [])
				await reopened.preload()
				const flushing = reopened.utils.flushWrites()
				void flushing.catch(() => {})
				await expect.poll(() => net.mutations().length).toBeGreaterThan(0)
				for (let i = 0; i < 12; i++) await tick()
				expect.soft(net.mutations()).toHaveLength(1)
				expect.soft(mutationCalls).toHaveBeenCalledTimes(1)
				net.rejectMutation()
				await expect.poll(() => result).toMatch(/rejected/)
				await flushing
			} finally {
				await reopened?.utils.close()
				await firstKit.close()
				await net.client.close()
			}
		})

test('resolved owner rebinding keeps receipts enqueued before adapter readiness', async () => {
	const raw = memoryAdapter(),
		owner = {}
	const config = {
		scope: 'early',
		online: () => false,
		execute: async (
			_ref: ReturnType<typeof makeFunctionReference<'mutation'>>,
			args: { id?: string },
		) => args.id ?? null,
		ledger: <T>(action: () => Promise<T>) => action(),
	}
	const definition: DeliveryDefinition = {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	}
	const first = deliveryQueue({ ...config, storage: raw, callerOwner: owner })
	first.register('write', definition)
	const oldReply = first.enqueue('write', 'owner:write', { id: 'old' })
	await first.flush()
	await first.close()
	let resolve!: (adapter: SyncPersistence) => void
	const input = new Promise<SyncPersistence>((yes) => {
		resolve = yes
	})
	const persistence = deferredPersistence(input, undefined, undefined, 'early', () =>
		second.bindCallerOwner(owner),
	)
	const second = deliveryQueue({ ...config, storage: persistence.adapter, online: () => true })
	second.register('write', definition)
	const earlyReply = second.enqueue('write', 'owner:write', { id: 'early' })
	persistence.start()
	resolve(raw)
	try {
		await second.flush()
		await expect(oldReply).resolves.toBe('old')
		await expect(earlyReply).resolves.toBe('early')
	} finally {
		await second.close()
	}
})

test('declaration neither consumes a lazy adapter nor binds its caller identity', async () => {
	const raw = memoryAdapter()
	let consumed = 0,
		bound = 0
	const lazy = {
		// oxlint-disable-next-line unicorn/no-thenable -- This fixture deliberately models a lazy adapter thenable.
		then: Promise.resolve(raw).then.bind(Promise.resolve(raw)),
	}
	const input = {
		...lazy,
		// oxlint-disable-next-line unicorn/no-thenable -- Count assimilation to detect eager adapter consumption.
		then(...args: Parameters<typeof lazy.then>) {
			consumed++
			return lazy.then(...args)
		},
	}
	// SAFETY: deferredPersistence accepts a lazy thenable and uses only Promise assimilation on start.
	const persistence = deferredPersistence(
		input as Promise<SyncPersistence>,
		undefined,
		undefined,
		'lazy',
		() => {
			bound++
		},
	)
	await tick()
	expect(consumed).toBe(0)
	expect(bound).toBe(0)
	persistence.start()
	await persistence.prepared
	expect(consumed).toBe(1)
	expect(bound).toBe(1)
})
