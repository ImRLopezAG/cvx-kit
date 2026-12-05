// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { ConvexError } from 'convex/values'
import { k } from '../src/k'
import { deliveryQueue, type DeliveryDefinition, type DeliveryWrite } from '../src/sync/delivery'
import { testStorage } from './fixture-sync/stores'
const definition: DeliveryDefinition = {
	targets: new Set(['rows']),
	activate: (_args, _id, answer) => answer(),
	landed: async () => undefined,
	confirmed() {},
}
// Handoff runs in the delivery queue over the shared outbox contract (adapters are proved in
// test/sync-*). Each case keeps its distinct arms once, with the adapters rotated across rows.
for (const [kind, serverLedger, detached] of [
	['memory', false, false],
	['node', false, true],
	['indexeddb', true, false],
	['expo', true, true],
] as const)
	test(`${kind} ledger=${serverLedger} detached=${detached}: peer hands real outcome to offline issuer`, async () => {
		const fixture = await testStorage(kind)
		const config = {
			storage: fixture.store,
			scope: 'A',
			retainOutcomes: true,
			serverLedger,
			ledger: <T>(action: () => Promise<T>) => action(),
			retryMs: 5,
		}
		let ownSends = 0,
			peerSends = 0
		const origin = deliveryQueue({
			...config,
			online: () => false,
			execute: async () => {
				ownSends++
				return null
			},
		})
		origin.register('rows\nwrite', definition)
		let peer: ReturnType<typeof deliveryQueue> | undefined
		try {
			const reply = origin.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			if (detached) await origin.close()
			peer = deliveryQueue({
				...config,
				online: () => true,
				execute: async () => {
					peerSends++
					return { n: 42n, bytes: new Uint8Array([1, 2]).buffer }
				},
			})
			peer.register('rows\nwrite', definition)
			const successor = peer.enqueue('rows\nwrite', 'x:write', {})
			await successor.stored
			await peer.flush()
			await expect(successor).resolves.toEqual({ n: 42n, bytes: new Uint8Array([1, 2]).buffer })
			expect(peerSends).toBe(2)
			expect(ownSends).toBe(0)
			await expect(reply).resolves.toEqual({ n: 42n, bytes: new Uint8Array([1, 2]).buffer })
			expect(peer.state().pendingCount).toBe(0)
			await expect.poll(async () => fixture.store.outbox!('A', (s) => s.entries.length)).toBe(0)
		} finally {
			origin.closeStoredCallers()
			await origin.close()
			peer?.closeStoredCallers()
			await peer?.close()
			await fixture.cleanup()
		}
	})

// SQLite and IndexedDB serialize the coded rejection (with bigint data) differently.
for (const kind of ['node', 'indexeddb'] as const)
	test(`${kind}: detached issuer reads coded peer rejection from durable storage`, async () => {
		const fixture = await testStorage(kind)
		const config = {
			scope: 'A',
			retainOutcomes: true,
			ledger: <T>(action: () => Promise<T>) => action(),
			retryMs: 5,
		}
		// Distinct adapter objects bypass process-local observer delivery, like separate documents.
		const origin = deliveryQueue({
			...config,
			storage: { ...fixture.store, channel: undefined },
			online: () => false,
			execute: async () => null,
		})
		let peer: ReturnType<typeof deliveryQueue> | undefined
		origin.register('rows\nwrite', definition)
		try {
			const reply = origin.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			await origin.close()
			peer = deliveryQueue({
				...config,
				storage: { ...fixture.store, channel: undefined },
				online: () => true,
				execute: async () => {
					throw Object.assign(new Error('Denied by server'), {
						code: 'FORBIDDEN',
						data: { n: 99n },
					})
				},
			})
			peer.register('rows\nwrite', definition)
			await peer.flush()
			expect(peer.state().pendingCount).toBe(0)
			expect(await fixture.store.outbox!('A', (s) => s.failed[0].settled?.error?.code)).toBe(
				'FORBIDDEN',
			)
			await expect(reply).rejects.toMatchObject({
				code: 'FORBIDDEN',
				message: 'Denied by server',
				data: { n: 99n },
			})
			await expect.poll(async () => fixture.store.outbox!('A', (s) => s.failed.length)).toBe(1)
		} finally {
			origin.closeStoredCallers()
			await origin.close()
			peer?.closeStoredCallers()
			await peer?.close()
			await fixture.cleanup()
		}
	})

test('retry cannot delete a peer result awaiting pickup', async () => {
	const fixture = await testStorage('memory')
	const q = deliveryQueue({
		storage: fixture.store,
		scope: 'A',
		retainOutcomes: true,
		online: () => false,
		ledger: (action) => action(),
		execute: async () => null,
	})
	try {
		for (const settled of [
			{ at: Date.now(), result: '"real-result"' },
			{ at: Date.now(), unknown: true },
		]) {
			await fixture.store.outbox!('A', (state) => {
				state.entries = [
					{
						id: 'peer',
						name: 'x:write',
						args: '{}',
						fingerprint: 'rows\nwrite',
						createdAt: 1,
						issuedBy: 'other-session',
						settled,
					},
				]
			})
			await q.retryWrite('peer')
			expect(await fixture.store.outbox!('A', (state) => state.entries[0]?.settled)).toEqual(
				settled,
			)
		}
	} finally {
		await q.close()
		await fixture.cleanup()
	}
})

for (const [kind, detached] of [
	['expo', false],
	['indexeddb', true],
] as const)
	test(`${kind} detached sender=${detached}: landed evidence cannot lose a delayed peer result`, async () => {
		const fixture = await testStorage(kind)
		const common = {
			scope: 'A',
			retainOutcomes: true,
			ledger: <T>(action: () => Promise<T>) => action(),
			retryMs: 100000,
		}
		const origin = deliveryQueue({
			...common,
			storage: fixture.store,
			online: () => false,
			execute: async () => null,
		})
		origin.register('rows\nwrite', definition)
		let release!: (value: string) => void,
			sends = 0
		const native = new Promise<string>((resolve) => {
			release = resolve
		})
		let sender: ReturnType<typeof deliveryQueue> | undefined,
			peer: ReturnType<typeof deliveryQueue> | undefined
		try {
			const reply = origin.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await reply.stored
			sender = deliveryQueue({
				...common,
				storage: fixture.store,
				online: () => true,
				execute: () => {
					sends++
					return native
				},
			})
			sender.register('rows\nwrite', definition)
			await expect.poll(() => sends).toBe(1)
			if (detached) await sender.close()
			peer = deliveryQueue({
				...common,
				storage: fixture.store,
				online: () => true,
				execute: async () => {
					throw Error('must not resend')
				},
			})
			peer.register('rows\nwrite', { ...definition, landed: async () => true })
			await peer.flush()
			expect(peer.state().pendingCount).toBe(0)
			expect(origin.state().pendingCount).toBe(1)
			expect(await fixture.store.outbox!('A', (s) => s.entries[0]?.settled?.unknown)).toBe(true)
			release('real-delayed-peer-result')
			let result: unknown
			void reply.then(
				(value) => {
					result = value
				},
				(error) => {
					result = error
				},
			)
			await expect.poll(() => result, { timeout: 1000 }).toBe('real-delayed-peer-result')
			await expect.poll(async () => fixture.store.outbox!('A', (s) => s.entries.length)).toBe(0)
		} finally {
			release('cleanup')
			origin.closeStoredCallers()
			await origin.close()
			sender?.closeStoredCallers()
			await sender?.close()
			peer?.closeStoredCallers()
			await peer?.close()
			await fixture.cleanup()
		}
	})

for (const kind of ['memory'] as const)
	test(`${kind}: sole ledger ACK settles unknown during hold and refreshes only after resume`, async () => {
		const fixture = await testStorage(kind)
		let acknowledge!: () => void,
			presentations = 0,
			confirmations = 0
		const q = deliveryQueue({
			storage: fixture.store,
			scope: 'held-ack',
			retainOutcomes: true,
			serverLedger: true,
			online: () => true,
			ledger: (action) => action(),
			execute: (_ref, args) =>
				new Promise((_resolve, reject) => {
					const { clientId, seq } = k
						.object({ clientId: k.string(), seq: k.number() })
						.parse(args._sync)
					acknowledge = () =>
						reject(
							new ConvexError({
								_sync: 'already-applied',
								clientId,
								seq,
							}),
						)
				}),
		})
		q.register('rows\nwrite', {
			...definition,
			activate: async (_args, _id, answer) => {
				const result = await answer()
				presentations++
				return result
			},
			confirmed() {
				confirmations++
			},
		})
		try {
			const reply = q.enqueue('rows\nwrite', 'x:write', {})
			void reply.catch(() => {})
			await expect.poll(() => !!acknowledge).toBe(true)
			q.hold()
			acknowledge()
			await expect(reply).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
			await q.flush()
			expect(presentations).toBe(0)
			expect(confirmations).toBe(0)
			expect(await fixture.store.outbox!('held-ack', (s) => s.entries)).toEqual([])
			await q.resume()
			await expect.poll(() => presentations).toBe(1)
			expect(confirmations).toBe(0)
		} finally {
			q.closeStoredCallers()
			await q.close()
			await fixture.cleanup()
		}
	})

for (const [kind, policy] of [
	['memory', 'default'],
	['node', 'zero'],
	['indexeddb', 'age'],
	['expo', 'count'],
	['node', 'clear'],
] as const)
	test(`${kind}: ${policy} diagnostic retention preserves an uncollected rejection`, async () => {
		const fixture = await testStorage(kind)
		const now = Date.now()
		const error = { code: 'DENIED', message: 'server denial', data: '{"n":1}' }
		await fixture.store.outbox!('A', (state) => {
			state.failed.push({
				id: 'sleeping',
				issuedBy: 'sleeping-session',
				name: 'x:write',
				args: '{"secret":1}',
				message: error.message,
				createdAt: now,
				failedAt: now - (policy === 'age' ? 2000 : 0),
				settled: { at: now, error },
			})
			if (policy === 'count')
				state.failed.push({
					id: 'newer',
					name: 'x:write',
					args: '{}',
					message: 'newer',
					createdAt: now,
					failedAt: now + 1,
				})
		})
		const q = deliveryQueue({
			storage: fixture.store,
			scope: 'A',
			retainOutcomes: true,
			online: () => false,
			execute: async () => null,
			ledger: (f) => f(),
			failedMaxEntries: policy === 'zero' ? 0 : policy === 'count' ? 1 : 100,
			failedMaxAgeMs: policy === 'age' ? 1000 : 7 * 86400000,
		})
		try {
			await q.flush()
			if (policy === 'clear') await q.clearFailed()
			const saved = await fixture.store.outbox!('A', (s) =>
				s.failed.find((r) => r.id === 'sleeping'),
			)
			expect(saved?.settled?.error).toEqual(error)
			expect(saved?.issuedBy).toBe('sleeping-session')
			const retained = policy === 'default'
			expect(q.state().failed.some((r) => r.id === 'sleeping')).toBe(retained)
			expect(saved?.args).toBe(retained ? '{"secret":1}' : '')
		} finally {
			await q.close()
			await fixture.cleanup()
		}
	})

test('delivery readiness exposes a missing definition and an uncertain predecessor', async () => {
	const fixture = await testStorage('memory')
	await fixture.store.outbox!('A', (s) => {
		const entry: DeliveryWrite = {
			id: 'legacy',
			name: 'x:write',
			args: '{}',
			fingerprint: 'rows\nwrite',
			createdAt: 1,
			collectionId: 'rows',
			targets: ['rows'],
			delivery: 'sent',
			sentBy: 'dead',
		}
		s.entries.push(entry)
	})
	const q = deliveryQueue({
		storage: fixture.store,
		scope: 'A',
		online: () => true,
		execute: async () => null,
		ledger: (f) => f(),
	})
	try {
		await q.flush()
		expect(q.state()).toMatchObject({
			canDeliver: false,
			pauseReason: 'preparing',
			pendingCount: 1,
		})
		q.register('rows\nwrite', definition)
		await q.flush()
		expect(q.state()).toMatchObject({
			canDeliver: false,
			pauseReason: 'preparing',
			pending: [{ status: 'uncertain' }],
		})
		await q.discardWrite('legacy')
		expect(q.state()).toMatchObject({ canDeliver: true, pauseReason: 'none', pendingCount: 0 })
	} finally {
		await q.close()
		await fixture.cleanup()
	}
})

test('diagnostic expiry runs before an uncollected outcome expires', async () => {
	const fixture = await testStorage('memory')
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
	const now = Date.now()
	await fixture.store.outbox!('A', (s) => {
		s.failed.push({
			id: 'sleeping',
			issuedBy: 'sleeping',
			name: 'x:write',
			args: '{"secret":1}',
			message: 'denied',
			createdAt: now,
			failedAt: now,
			settled: { at: now, error: { code: 'DENIED', message: 'denied' } },
		})
	})
	const q = deliveryQueue({
		storage: fixture.store,
		scope: 'A',
		retainOutcomes: true,
		online: () => false,
		execute: async () => null,
		ledger: (f) => f(),
		failedMaxAgeMs: 1000,
	})
	try {
		await q.flush()
		expect(q.state().failed).toHaveLength(1)
		await vi.advanceTimersByTimeAsync(1001)
		const saved = await fixture.store.outbox!('A', (s) => s.failed[0])
		expect(saved.args).toBe('')
		expect(saved.settled).toMatchObject({
			diagnostic: false,
			error: { code: 'DENIED', message: 'denied' },
		})
		expect(q.state().failed).toHaveLength(0)
		await vi.advanceTimersByTimeAsync(5 * 60000)
		expect(await fixture.store.outbox!('A', (s) => s.failed)).toEqual([])
	} finally {
		await q.close()
		vi.useRealTimers()
		await fixture.cleanup()
	}
})
