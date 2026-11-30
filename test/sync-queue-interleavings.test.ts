import { test, expect } from 'vite-plus/test'
import { storageKinds, testStorage } from './fixture-sync/stores'
import { writeQueue, SyncRetryableWriteError } from '../src/sync/write-queue'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'

const manifest = unsafeTrustGeneratedSyncManifest({
	patch: {
		format: 1,
		eligibility: 'write',
		fingerprint: 'x',
		table: 'items',
		operation: 'patch',
		fields: ['name'],
		validators: {},
		server: [],
		constraints: {},
		idArg: 'id',
		lifetimeMs: 60000,
	},
})
function random(seed: number) {
	return () => {
		seed ^= seed << 13
		seed ^= seed >>> 17
		seed ^= seed << 5
		return (seed >>> 0) / 4294967296
	}
}
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

for (const kind of storageKinds)
	test(`owned caller state machine: ${kind}, seeds 1..40`, async () => {
		const fixture = await testStorage(kind)
		try {
			for (let seed = 1; seed <= 40; seed++) {
				const rng = random(seed),
					scope = `seed-${seed}`
				let closed = false
				let online = false,
					storageFault = false,
					sendFault = 0,
					refreshFault = false,
					gate: (() => void) | undefined
				const base = fixture.store.outbox!
				// SAFETY: the fault wrapper forwards the same generic atomic transaction and selection after injection.
				const store = {
					...fixture.store,
					outbox: (async (...args: Parameters<typeof base>) => {
						if (storageFault) {
							storageFault = false
							throw Error('storage fault')
						}
						return base(...args)
					}) as typeof base,
				}
				const q = writeQueue({
					scope,
					storage: store,
					durable: false,
					manifest,
					options: { retryMs: 5 },
					online: () => online,
					ledger: (f) => f(),
					confirmed: () => {},
					execute: async () => {
						if (sendFault === 1) {
							sendFault = 0
							throw Error('send terminal')
						}
						if (sendFault === 2) {
							sendFault = 0
							throw new SyncRetryableWriteError('lost ack')
						}
						if (sendFault === 3) {
							sendFault = 0
							await new Promise<void>((resolve) => {
								gate = resolve
							})
						}
						return null
					},
					activate: async (_e, a) => {
						const result = await a()
						if (refreshFault) {
							refreshFault = false
							throw Error('refresh terminal')
						}
						return result
					},
				})
				await q.ready
				const issued: { id: string; settled: boolean; promise: Promise<unknown> }[] = []
				const check = () => {
					const owners = q.ownership(),
						state = q.state()
					expect(new Set(owners.map((o) => o.id)).size, `seed ${seed}`).toBe(owners.length)
					for (const call of issued)
						if (!call.settled) {
							expect(
								owners.some((o) => o.id === call.id),
								`seed ${seed}, unowned ${call.id}`,
							).toBe(true)
							expect(
								state.pending.some((e) => e.id === call.id) ||
									state.failed.some((e) => e.id === call.id),
								`seed ${seed}, invisible ${call.id}`,
							).toBe(true)
						}
				}
				try {
					for (let step = 0; step < 40; step++) {
						if (seed % 5 === 0 && step === 20 + (seed % 19)) {
							q.close()
							closed = true
							await Promise.all(issued.map((call) => call.promise))
							check()
							break
						}
						const action = Math.floor(rng() * 14)
						if (action < 4) {
							const prior = new Set(q.ownership().map((o) => o.id))
							const p = q.enqueue('patch', { id: 'row', name: `${seed}/${step}` })
							const id = q.ownership().find((o) => !prior.has(o.id))!.id
							// SAFETY: the placeholder is replaced with this call's handled promise before observation.
							const call = { id, settled: false, promise: Promise.resolve() as Promise<unknown> }
							call.promise = p.then(
								(v) => {
									call.settled = true
									return v
								},
								(e) => {
									call.settled = true
									return e
								},
							)
							issued.push(call)
						} else if (action === 4) {
							online = !online
							q.changed()
						} else if (action === 5) {
							q.hold()
						} else if (action === 6) {
							void q.resume().catch(() => {})
						} else if (action === 7) {
							sendFault = 1 + Math.floor(rng() * 3)
						} else if (action === 8) {
							refreshFault = true
						} else if (action === 9) {
							storageFault = true
						} else if (action === 10) {
							// A peer completes/removes or owns the oldest entry. Expired leases are stealable.
							await base(scope, (s) => {
								if (rng() < 0.5) s.entries = s.entries.slice(1)
								else if (s.entries[0]) {
									s.entries[0].owner = 'peer'
									s.entries[0].leaseUntil = Date.now() - 1
								}
							})
							q.changed()
						} else if (action === 11) {
							await base(scope, (s) => {
								if (s.entries[0]) s.entries[0].fingerprint = 'deployment-changed'
							})
							void q.retry().catch(() => {})
						} else if (action === 12) {
							void q.purge().catch(() => {})
						} else {
							gate?.()
							gate = undefined
							void q.retry().catch(() => {})
						}
						await turn()
						await Promise.resolve()
						check()
					}
					gate?.()
					gate = undefined
					storageFault = false
					sendFault = 0
					refreshFault = false
					online = true
					if (!closed) {
						await q.resume()
						await q.retry()
						await q.flush()
					}
					await Promise.resolve()
					check()
					expect(
						issued.every((c) => c.settled),
						`quiescent seed ${seed}`,
					).toBe(true)
					expect(q.ownership(), `quiescent seed ${seed}`).toEqual([])
				} finally {
					gate?.()
					q.close()
					await Promise.all(issued.map((c) => c.promise))
				}
			}
		} finally {
			await fixture.cleanup()
		}
	})
