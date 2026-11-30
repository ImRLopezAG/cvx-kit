import { test, expect } from 'vite-plus/test'
import { outboxCharge } from '../src/sync/outbox-records'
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
async function recover(q: ReturnType<typeof writeQueue>) {
	for (let attempt = 0; ; attempt++) {
		try {
			await q.retry()
			await q.flush()
			return
		} catch (error) {
			// A previously running attempt may still report its retryable refresh failure.
			// Recover independently of that attempt before asserting online quiescence.
			if (!(error instanceof SyncRetryableWriteError) || attempt >= 8) throw error
			await turn()
		}
	}
}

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
					refreshRetries = 0,
					gate: (() => void) | undefined
				const accountingFailures: string[] = []
				const base = fixture.store.outbox!
				// SAFETY: the fault wrapper forwards the same generic atomic transaction and selection after injection.
				const store = {
					...fixture.store,
					outbox: (async (...args: Parameters<typeof base>) => {
						if (storageFault) {
							storageFault = false
							throw Error('storage fault')
						}
						const result = await base(...args)
						await base(scope, (state) => {
							const recomputed = [...state.entries, ...state.failed].reduce(
								(sum, entry) => sum + outboxCharge(entry),
								0,
							)
							if (state.bytes !== recomputed || state.bytes > 16000)
								accountingFailures.push(JSON.stringify({ seed, bytes: state.bytes, recomputed }))
						})
						return result
					}) as typeof base,
				}
				const q = writeQueue({
					scope,
					storage: store,
					durable: false,
					manifest,
					options: { retryMs: 5, maxBytes: 16000 },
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
						if (refreshRetries > 0) {
							refreshRetries--
							throw new SyncRetryableWriteError('refresh retry')
						}
						if (refreshFault) {
							refreshFault = false
							throw Error('refresh terminal')
						}
						return result
					},
				})
				await q.ready
				const issued: { id: string; settled: boolean; promise: Promise<unknown> }[] = []
				const check = async () => {
					await base(scope, (state) => {
						const recomputed = [...state.entries, ...state.failed].reduce(
							(sum, entry) => sum + outboxCharge(entry),
							0,
						)
						expect(state.bytes, `seed ${seed}, command accounting`).toBe(recomputed)
						expect(state.bytes, `seed ${seed}, command capacity`).toBeLessThanOrEqual(16000)
					})
					expect(accountingFailures).toEqual([])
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
							await check()
							break
						}
						const action = Math.floor(rng() * 15)
						if (action < 4) {
							const prior = new Set(q.ownership().map((o) => o.id))
							const p = q.enqueue('patch', {
								id: 'row',
								name: `${seed}/${step}` + ['"', '\\', '\n'][step % 3].repeat(step * 10),
							})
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
						} else if (action === 14) {
							refreshRetries = 1 + Math.floor(rng() * 3)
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
						await check()
					}
					gate?.()
					gate = undefined
					storageFault = false
					sendFault = 0
					refreshFault = false
					refreshRetries = 0
					online = true
					if (!closed) {
						await q.resume()
						await recover(q)
					}
					await Promise.resolve()
					await check()
					expect(
						issued.every((c) => c.settled),
						`quiescent seed ${seed}`,
					).toBe(true)
					expect(q.ownership(), `quiescent seed ${seed}`).toEqual([])
					expect(accountingFailures).toEqual([])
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

// These schedules guarantee the two confirming recovery branches instead of relying
// on random command selection to reach a checkpoint with an outstanding refresh.
for (const kind of storageKinds)
	for (const restart of [false, true])
		test(`confirming/dependency property: ${kind}, restart=${restart}, seeds 41..48`, async () => {
			const fixture = await testStorage(kind)
			const definitions = unsafeTrustGeneratedSyncManifest({
				...manifest,
				insert: { ...manifest.patch, operation: 'insert' as const },
			})
			try {
				for (let seed = 41; seed <= 48; seed++) {
					const rng = random(seed),
						scope = `confirm-${restart}-${seed}`
					const accountingFailures: string[] = []
					const base = fixture.store.outbox!
					let online = false,
						failures = restart ? Infinity : 1 + Math.floor(rng() * 4),
						sends = 0,
						attempts = 0
					// SAFETY: the wrapper forwards the atomic generic return value unchanged.
					const storage = {
						...fixture.store,
						outbox: (async (...args: Parameters<typeof base>) => {
							const result = await base(...args)
							await base(scope, (state) => {
								const recomputed = [...state.entries, ...state.failed].reduce(
									(sum, entry) => sum + outboxCharge(entry),
									0,
								)
								if (state.bytes !== recomputed || state.bytes > 30000)
									accountingFailures.push(JSON.stringify({ seed, bytes: state.bytes, recomputed }))
							})
							return result
						}) as typeof base,
					}
					const open = () =>
						writeQueue({
							scope,
							storage,
							durable: false,
							manifest: definitions,
							options: { retryMs: 1, maxBytes: 30000 },
							online: () => online,
							ledger: (f) => f(),
							confirmed: () => {},
							execute: async (name) => {
								sends++
								return name === 'insert' ? 'real-id' : null
							},
							activate: async (_entry, answer) => {
								const result = await answer()
								attempts++
								if (failures > 0) {
									failures--
									throw new SyncRetryableWriteError('refresh unavailable')
								}
								return result
							},
						})
					let q = open()
					const calls: Promise<unknown>[] = []
					try {
						await q.ready
						calls.push(
							q
								.enqueue('insert', { name: 'parent' }, { clientKey: 'sync:local:parent' })
								.catch((e) => e),
						)
						calls.push(
							q
								.enqueue('patch', {
									id: 'sync:local:parent',
									name: ['"', '\\', '\n'][seed % 3].repeat(100 + Math.floor(rng() * 800)),
								})
								.catch((e) => e),
						)
						await q.flush()
						online = true
						await q.flush().catch(() => {})
						if (restart) {
							expect(attempts).toBeGreaterThan(0)
							expect(q.state().pending.some((e) => e.result !== undefined)).toBe(true)
							q.close()
							await Promise.all(calls)
							failures = 0
							q = open()
							await q.ready
						}
						// Explicit flush retries and scheduled retry both use the saved checkpoint.
						await recover(q)
						await Promise.all(calls)
						expect(q.state().pending).toEqual([])
						expect(q.state().failed).toEqual([])
						expect(q.ownership()).toEqual([])
						expect(sends).toBe(2)
						expect(accountingFailures).toEqual([])
					} finally {
						q.close()
						await Promise.all(calls)
					}
				}
			} finally {
				await fixture.cleanup()
			}
		})
