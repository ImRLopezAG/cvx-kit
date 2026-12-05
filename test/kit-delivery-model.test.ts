// @vitest-environment node
import { ConvexError } from 'convex/values'
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { createKit } from '../src/sync'
import { deliveryQueue, type DeliveryWrite } from '../src/sync/delivery'
import type { SyncPersistence } from '../src/sync'
import {
	bindScopePersistence,
	openedScopeRegistry,
	ScopeRetiredError,
} from '../src/sync/opened-scopes'
import { testStorage } from './fixture-sync/stores'
import { nativeClient } from './fixture-sync/native-client'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { recheckClient } from '../src/sync/client'
import { refusalIdentity } from '../src/sync/refusal'
// createKit loads this engine with a dynamic import. Load it up front: the module runner fetches
// it in wall-clock time, which the turn-counted polls below must not have to cover.
import '../src/sync/collection'
function deferred<T>() {
	let resolve!: (v: T) => void, reject!: (e: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
const pump = () => new Promise<void>((resolve) => setImmediate(resolve))
function random(seed: number) {
	let state = seed
	return (max: number) => {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		return (state >>> 0) % max
	}
}
// Seeds 1..32 reach every deterministic schedule (seed % 3 commit phase,
// seed % 4 claim transfer, review18/19 scenarios 8..17); the slower
// asynchronous IndexedDB run stops after scenario 15. Set MODEL_SEED to
// replay one seed.
for (const kind of ['memory', 'indexeddb'] as const)
	test(`${kind}: seeded delivery model`, async () => {
		const storage = await testStorage(kind),
			count = kind === 'memory' ? 32 : 16
		const coverage = {
			calls: 0,
			queries: 0,
			reentrant: 0,
			storagePauses: 0,
			commits: { sent: 0, ack: 0, reject: 0 },
			lateCommits: 0,
			doubleTakeovers: 0,
			peerRejections: 0,
			retiredWaits: 0,
			lateSuccesses: 0,
			uncertainSuccesses: 0,
			events: Array.from({ length: 18 }, () => 0),
		}
		try {
			for (
				let seed = Number(process.env.MODEL_SEED ?? 1);
				seed <= (process.env.MODEL_SEED ? Number(process.env.MODEL_SEED) : count);
				seed++
			) {
				const choose = random(seed),
					scope = `model-${seed}`,
					serverLedger = seed % 2 === 0
				const violations: string[] = []
				const rows = new Set<number>(),
					effects = new Map<number, number>(),
					highWater = new Map<string, number>(),
					attempts = new Map<string, number>()
				const native: {
					id: number
					session: number
					done: boolean
					engine?: { clientId: string; seq: number }
					answer: ReturnType<typeof deferred<string>>
				}[] = []
				const queries: {
					value: boolean | undefined
					answer: ReturnType<typeof deferred<boolean | undefined>>
				}[] = []
				const work: Promise<unknown>[] = [],
					issued: {
						id: number
						session: number
						outcome?: { result: string } | { error: string; code?: string }
					}[] = []
				let pause: ReturnType<typeof deferred<void>> | undefined,
					nextId = 0,
					progress = false
				let commit:
					| {
							phase: 'sent' | 'ack' | 'reject'
							entered: boolean
							release: ReturnType<typeof deferred<void>>
					  }
					| undefined
				const adapter: SyncPersistence = {
					...storage.store,
					async outbox(s, change, select) {
						const waiting = pause
						if (waiting) await waiting.promise
						let phase: 'sent' | 'ack' | 'reject' | undefined
						const result = await storage.store.outbox!(
							s,
							(state) => {
								const before = state.entries.map((e) => ({
									id: e.id,
									// SAFETY: only model-created records and arguments enter this fixture.
									delivery: (e as DeliveryWrite).delivery,
								}))
								const value = change(state)
								if (
									before.some(
										(e) =>
											e.delivery === 'queued' &&
											state.entries.some(
												// SAFETY: only model-created records and arguments enter this fixture.
												(row) => row.id === e.id && (row as DeliveryWrite).delivery === 'sent',
											),
									)
								)
									phase = 'sent'
								if (before.some((e) => !state.entries.some((row) => row.id === e.id)))
									phase = state.failed.some((row) => before.some((e) => row.id === e.id))
										? 'reject'
										: 'ack'
								return value
							},
							select,
						)
						if (commit && !commit.entered && phase === commit.phase) {
							commit.entered = true
							coverage.commits[phase]++
							await commit.release.promise
						}
						return result
					},
				}
				const sessions: {
					q: ReturnType<typeof deliveryQueue>
					online: boolean
					closed: boolean
					purging: boolean
					dead: boolean
					hook?: 'purge' | 'close' | 'discard'
				}[] = []
				const spawn = (promise: Promise<unknown>) => {
					work.push(promise.catch(() => {}))
				}
				function resolveCall(index: number, success: boolean) {
					const call = native[index]
					if (!call || call.done) return false
					call.done = true
					if (success) {
						let apply = true
						if (call.engine) {
							const { clientId, seq } = call.engine
							apply = seq > (highWater.get(clientId) ?? 0)
							if (apply) highWater.set(clientId, seq)
						}
						if (apply) {
							rows.add(call.id)
							effects.set(call.id, (effects.get(call.id) ?? 0) + 1)
						}
						if (sessions[call.session].dead) coverage.lateCommits++
						if (!apply && call.engine)
							call.answer.reject(new ConvexError({ _sync: 'already-applied', ...call.engine }))
						else call.answer.resolve(`result:${call.id}`)
					} else call.answer.reject(new Error(`server-rejection:${call.id}`))
					return true
				}
				function open(s: string) {
					const index = sessions.length
					const session = {
						online: true,
						closed: false,
						purging: false,
						dead: false,
						// SAFETY: this fixture constructs every record and argument with this shape.
						hook: undefined as 'purge' | 'close' | 'discard' | undefined,
						// SAFETY: this fixture constructs every record and argument with this shape.
						q: undefined! as ReturnType<typeof deliveryQueue>,
					}
					const q = deliveryQueue({
						storage: adapter,
						scope: s,
						serverLedger,
						online: () => session.online,
						ledger: (f) => f(),
						retryMs: 100000000,
						execute: (_ref, args) => {
							coverage.calls++
							if (session.closed || session.purging) violations.push('handoff after teardown')
							if (args.scope !== s) violations.push('cross-scope handoff')
							// SAFETY: this fixture constructs every record and argument with this shape.
							const engine = args._sync as { clientId: string; seq: number } | undefined
							if (engine) {
								if (engine.seq < (attempts.get(engine.clientId) ?? 0))
									violations.push('ledger sequence out of order')
								attempts.set(engine.clientId, engine.seq)
							}
							const answer = deferred<string>()
							// SAFETY: this fixture constructs every record and argument with this shape.
							native.push({ id: args.id as number, session: index, done: false, engine, answer })
							return answer.promise
						},
					})
					session.q = q
					sessions.push(session)
					for (const key of ['a', 'b'])
						q.register(key, {
							targets: new Set([key]),
							activate: (_a, _id, answer) => answer(),
							landed: (entry) => {
								// SAFETY: this fixture constructs every record and argument with this shape.
								const args = JSON.parse(entry.args) as { id: number }
								const answer = deferred<boolean | undefined>(),
									value = !progress && choose(4) === 0 ? undefined : rows.has(args.id)
								coverage.queries++
								queries.push({ value, answer })
								return answer.promise
							},
							confirmed() {},
						})
					q.subscribe(() => {
						const row = q.state().pending.find((w) => w.status === 'sent')
						const action = session.hook
						if (!row || !action) return
						session.hook = undefined
						coverage.reentrant++
						if (action === 'discard') spawn(q.discardWrite(row.id))
						else if (action === 'close') {
							session.closed = true
							spawn(q.close())
						} else {
							session.purging = true
							spawn(
								q.purge().finally(() => {
									session.purging = false
								}),
							)
						}
					})
					return session
				}
				const primary = open(scope),
					peer = open(scope),
					outside = open(scope + '-other')
				const enqueue = (index: number, key = choose(2) ? 'a' : 'b') => {
					const session = sessions[index]
					if (session.closed || session.purging) return false
					const item: (typeof issued)[number] = { id: ++nextId, session: index }
					issued.push(item)
					spawn(
						session.q
							.enqueue(key, 'model:write', {
								id: item.id,
								scope: index === 2 ? scope + '-other' : scope,
							})
							.then(
								(value) => {
									item.outcome = { result: String(value) }
								},
								(error) => {
									item.outcome = { error: String(error.message), code: error.code }
								},
							),
					)
					return true
				}
				try {
					await Promise.all(sessions.map((s) => s.q.flush()))
					// Deterministic post-commit schedules complement random events. Keep
					// sessions open: teardown must never be the reason a caller settles.
					const phase = (['sent', 'ack', 'reject'] as const)[seed % 3]
					commit = { phase, entered: false, release: deferred<void>() }
					enqueue(0)
					for (let turn = 0; turn < 160 && !commit.entered; turn++) {
						if (phase !== 'sent')
							for (let n = 0; n < native.length; n++) resolveCall(n, phase === 'ack')
						await pump()
					}
					expect(commit.entered).toBe(true)
					primary.q.hold()
					expect(primary.q.state().holdCause).toBe('manual')
					commit.release.resolve()
					commit = undefined
					spawn(primary.q.resume())
					for (let turn = 0; turn < 160 && !issued[0].outcome; turn++) {
						for (let n = 0; n < native.length; n++) resolveCall(n, true)
						for (const query of queries.splice(0)) query.answer.resolve(query.value)
						await pump()
					}
					expect(issued[0].outcome).toEqual(
						phase === 'reject'
							? { error: 'server-rejection:1', code: 'WRITE_FAILED' }
							: { result: 'result:1' },
					)
					if (seed % 4 === 1) {
						// Transfer the claim while the original caller stays alive, then
						// acknowledge on the peer. The origin must recover its own result.
						enqueue(0)
						const origin = issued.at(-1)!
						for (let turn = 0; turn < 160 && !native.some((c) => c.id === origin.id); turn++)
							await pump()
						await storage.store.outbox!(scope, (state) => {
							for (const row of state.entries) row.leaseUntil = 0
						})
						spawn(peer.q.retry())
						for (let turn = 0; turn < 80; turn++) {
							for (const query of queries.splice(0)) {
								coverage.events[10]++
								query.answer.resolve(query.value)
							}
							await pump()
						}
						for (let n = 0; n < native.length; n++) resolveCall(n, true)
						for (let round = 0; round < 8 && !origin.outcome; round++) {
							spawn(peer.q.retry())
							spawn(primary.q.retry())
							for (let turn = 0; turn < 24; turn++) {
								for (const query of queries.splice(0)) {
									coverage.events[10]++
									query.answer.resolve(query.value)
								}
								await pump()
							}
						}
						expect(origin.outcome).toEqual({ result: `result:${origin.id}` })
					}

					// Review18: deliberately keep transports unresolved across two lease
					// takeovers. Random events alone rarely reach this ordered prefix.
					const scenario = seed % 64
					if (scenario >= 8 && scenario <= 14) {
						async function until(check: () => boolean) {
							for (let turn = 0; turn < 320 && !check(); turn++) {
								for (const query of queries.splice(0)) query.answer.resolve(query.value)
								await pump()
							}
							expect(check(), `review18 scenario=${scenario}`).toBe(true)
						}
						const expire = () =>
							storage.store.outbox!(scope, (state) => {
								for (const row of state.entries) row.leaseUntil = 0
							})
						enqueue(0, 'a')
						const origin = issued.at(-1)!
						await until(() => native.some((c) => c.id === origin.id))
						const originalCall = native.findIndex((c) => c.id === origin.id)
						const writeId = primary.q.state().pending.find((w) => w.args.id === origin.id)!.id
						await expire()
						if (scenario === 14) {
							spawn(peer.q.retry())
							await until(() => native.some((c) => c.id === origin.id && c.session === 1))
							await expire()
							spawn(primary.q.retry())
							await until(() => native.filter((c) => c.id === origin.id).length === 3)
							enqueue(0, 'a')
							const later = issued.at(-1)!
							resolveCall(originalCall, true)
							await until(() => !!origin.outcome && native.some((c) => c.id === later.id))
							expect(origin.outcome).toEqual({ result: `result:${origin.id}` })
							resolveCall(
								native.findIndex((c) => c.id === later.id),
								true,
							)
							await until(() => !!later.outcome)
							for (let n = 0; n < native.length; n++) resolveCall(n, true)
							coverage.lateSuccesses++
						} else if (scenario <= 11) {
							spawn(peer.q.retry())
							if (!serverLedger) {
								await until(() =>
									peer.q.state().pending.some((w) => w.id === writeId && w.status === 'uncertain'),
								)
								spawn(peer.q.retryWrite(writeId))
							}
							await until(() => native.some((c) => c.id === origin.id && c.session === 1))
							const peerCall = native.findIndex((c) => c.id === origin.id && c.session === 1)
							resolveCall(originalCall, false)
							for (let turn = 0; turn < 24; turn++) await pump()
							expect(origin.outcome).toBeUndefined()
							await expire()
							spawn(primary.q.retry())
							if (!serverLedger) {
								await until(() =>
									primary.q
										.state()
										.pending.some((w) => w.id === writeId && w.status === 'uncertain'),
								)
								spawn(primary.q.retryWrite(writeId))
							}
							await until(() => native.filter((c) => c.id === origin.id).length === 3)
							const currentCall = native.findLastIndex((c) => c.id === origin.id)
							enqueue(0, 'a')
							const later = issued.at(-1)!
							// The peer rejection belongs to its older attempt, never A's new claim.
							resolveCall(peerCall, false)
							spawn(peer.q.retry())
							for (let turn = 0; turn < 24; turn++) await pump()
							expect(origin.outcome).toBeUndefined()
							expect(native.some((c) => c.id === later.id)).toBe(false)
							resolveCall(currentCall, true)
							await until(() => !!origin.outcome)
							expect(origin.outcome).toEqual({ result: `result:${origin.id}` })
							await until(() => native.some((c) => c.id === later.id))
							resolveCall(
								native.findIndex((c) => c.id === later.id),
								true,
							)
							await until(() => !!later.outcome)
							coverage.doubleTakeovers++
							coverage.peerRejections++
						} else {
							// A peer terminal decision frees queue progress, but the original
							// caller still owns its pending native result. Do not settle it early.
							await peer.q.discardWrite(writeId)
							spawn(primary.q.retry())
							enqueue(0, 'a')
							const later = issued.at(-1)!
							await until(() => native.some((c) => c.id === later.id))
							expect(origin.outcome).toBeUndefined()
							resolveCall(
								native.findIndex((c) => c.id === later.id),
								true,
							)
							await until(() => !!later.outcome)
							let flushed = false
							spawn(
								primary.q.flush().then(() => {
									flushed = true
								}),
							)
							await until(() => flushed)
							expect(native[originalCall].done).toBe(false)
							expect(origin.outcome).toBeUndefined()
							resolveCall(originalCall, false)
							await until(() => !!origin.outcome)
							expect(origin.outcome).toEqual({
								error: `server-rejection:${origin.id}`,
								code: 'WRITE_FAILED',
							})
							coverage.retiredWaits++
						}
					}

					// Review19: an old successful call must wake a recovered uncertainty
					// even when no native wait remains. No retry is allowed after success.
					if (scenario === 15 || scenario === 17) {
						async function until(check: () => boolean) {
							for (let turn = 0; turn < 320 && !check(); turn++) {
								for (const query of queries.splice(0)) query.answer.resolve(query.value)
								await pump()
							}
							expect(check(), `review19 scenario=${scenario}`).toBe(true)
						}
						const expire = () =>
							storage.store.outbox!(scope, (state) => {
								for (const row of state.entries) row.leaseUntil = 0
							})
						enqueue(0, 'a')
						const origin = issued.at(-1)!
						await until(() => native.some((c) => c.id === origin.id))
						const original = native.findIndex((c) => c.id === origin.id)
						const id = primary.q.state().pending.find((w) => w.args.id === origin.id)!.id
						await expire()
						spawn(peer.q.retry())
						await until(() =>
							peer.q.state().pending.some((w) => w.id === id && w.status === 'uncertain'),
						)
						spawn(peer.q.retryWrite(id))
						await until(() => native.some((c) => c.id === origin.id && c.session === 1))
						const replacement = native.findIndex((c) => c.id === origin.id && c.session === 1)
						await expire()
						spawn(primary.q.retry())
						await until(() =>
							primary.q.state().pending.some((w) => w.id === id && w.status === 'uncertain'),
						)
						if (scenario === 17) {
							resolveCall(replacement, false)
							for (let turn = 0; turn < 24; turn++) await pump()
							expect(origin.outcome).toBeUndefined()
						}
						enqueue(0, 'a')
						const later = issued.at(-1)!
						let drained = false
						spawn(
							primary.q.flush().then(() => {
								drained = true
							}),
						)
						await until(() => drained)
						resolveCall(original, true)
						await until(() => !!origin.outcome && native.some((c) => c.id === later.id))
						expect(origin.outcome).toEqual({ result: `result:${origin.id}` })
						if (scenario === 15) expect(native[replacement].done).toBe(false)
						resolveCall(
							native.findIndex((c) => c.id === later.id),
							true,
						)
						await until(() => !!later.outcome)
						if (scenario === 15) resolveCall(replacement, false)
						coverage.uncertainSuccesses++
					}

					enqueue(2)
					for (let step = 0; step < 24; step++) {
						const index = choose(3),
							session = sessions[index],
							q = session.q,
							event = choose(18)
						let acted = false
						if (event < 3) acted = enqueue(index)
						else if (event === 3) {
							acted = !session.closed
							session.online = !session.online
							q.changed()
						} else if (event === 4 && !session.closed && !q.state().held) {
							acted = true
							q.hold()
							expect(q.state().holdCause).toBe('manual')
						} else if (event === 5 && !session.closed && q.state().held) {
							acted = true
							spawn(q.resume())
						} else if (event === 6 && !session.closed && !session.purging) {
							acted = true
							session.purging = true
							spawn(
								q.purge().finally(() => {
									session.purging = false
								}),
							)
						} else if (event === 7) {
							const row = q.state().pending[0]
							if (row) {
								acted = true
								spawn(q.discardWrite(row.id))
							}
						} else if (event === 8) {
							const row = q.state().pending.find((w) => w.status === 'uncertain')
							if (
								row &&
								!rows.has(Number(row.args.id)) &&
								!native.some((c) => c.id === row.args.id && !c.done)
							) {
								acted = true
								// SAFETY: this fixture constructs every record and argument with this shape.
								spawn(q.retryWrite(row.id))
							}
						} else if (event === 9) acted = resolveCall(choose(native.length || 1), choose(3) !== 0)
						else if (event === 10) {
							const query = queries.shift()
							if (query) {
								acted = true
								query.answer.resolve(query.value)
							}
						} else if (event === 11 && !session.closed) {
							acted = true
							session.hook = (['purge', 'close', 'discard'] as const)[choose(3)]
						} else if (event === 12 && !pause) {
							acted = true
							pause = deferred<void>()
							coverage.storagePauses++
						} else if (event === 13 && pause) {
							acted = true
							pause.resolve()
							pause = undefined
						} else if (event === 14 && !session.closed) {
							acted = true
							session.closed = true
							session.dead = true
							spawn(q.close())
							// Remote work is independent of client lifetime and may still commit.
						} else if (event === 15 && !peer.closed) {
							const expired = await storage.store.outbox!(scope, (state) => {
								let changed = false
								for (const row of state.entries)
									if (row.leaseUntil) {
										row.leaseUntil = 0
										changed = true
									}
								return changed
							})
							acted = expired
							if (expired) spawn(peer.q.retry())
						} else if (event === 16 && !session.closed) {
							acted = true
							spawn(q.flush())
						} // Event 17 leaves transports unresolved; it is a no-op, never counted as coverage.
						if (acted) coverage.events[event]++
						for (let turn = 0; turn < (kind === 'indexeddb' ? 12 : 2); turn++) await pump()
						expect(violations).toEqual([])
						for (const item of issued) {
							if (item.outcome && 'error' in item.outcome)
								expect(item.outcome.code).toEqual(expect.any(String))
							expect(effects.get(item.id) ?? 0).toBeLessThanOrEqual(1)
							if (item.outcome && 'error' in item.outcome && item.outcome.code === 'WRITES_PURGED')
								expect(
									rows.has(item.id),
									`purged command applied: seed=${seed}, id=${item.id}`,
								).toBe(false)
							if (item.outcome && 'result' in item.outcome) {
								expect(item.outcome.result).toBe(`result:${item.id}`)
								expect(rows.has(item.id)).toBe(true)
							}
							if (
								item.outcome &&
								'error' in item.outcome &&
								item.outcome.error.startsWith('server-rejection:')
							)
								expect(item.outcome.error).toBe(`server-rejection:${item.id}`)
							if (!item.outcome)
								expect(
									sessions.some((s) => s.q.state().pending.some((w) => w.args.id === item.id)) ||
										native.some((call) => call.id === item.id && !call.done),
								).toBe(true)
						}
					}
					pause?.resolve()
					pause = undefined
					for (const query of queries.splice(0)) query.answer.resolve(query.value)
					// Bounded progress with live sessions. Resolve all remote work, including
					// work accepted before client death, and refresh from current server rows.
					progress = true
					for (const s of sessions) {
						s.hook = undefined
						s.online = true
					}
					if (!sessions.some((s) => !s.closed && s !== outside)) open(scope)
					if (outside.closed) open(scope + '-other')
					const progressing = new Set<(typeof sessions)[number]>()
					for (let round = 0; round < 96; round++) {
						for (let n = 0; n < native.length; n++) resolveCall(n, true)
						for (const query of queries.splice(0)) query.answer.resolve(query.value)
						if (round % 4 === 0)
							for (const name of [scope, scope + '-other'])
								await storage.store.outbox!(name, (state) => {
									for (const row of state.entries) row.leaseUntil = 0
								})
						for (const session of sessions)
							if (!session.closed && !progressing.has(session)) {
								progressing.add(session)
								spawn(
									session.q
										.resume()
										.then(() => session.q.retry())
										.finally(() => progressing.delete(session)),
								)
							}
						for (let turn = 0; turn < (kind === 'indexeddb' ? 20 : 4); turn++) await pump()
						// Fully terminal schedules need no further progress rounds. Keep the full
						// bound for uncertain/blocked work, including every starvation assertion.
						if (
							!progressing.size &&
							!queries.length &&
							native.every((call) => call.done) &&
							issued.every((item) => item.outcome) &&
							sessions.every((session) => session.closed || !session.q.state().pendingCount)
						)
							break
					}
					for (const item of issued) {
						if (item.outcome && 'error' in item.outcome && item.outcome.code === 'WRITES_PURGED')
							expect(
								rows.has(item.id),
								`purged command applied after progress: seed=${seed}, id=${item.id}`,
							).toBe(false)
						const durable = await storage.store.outbox!(
							item.session === 2 ? scope + '-other' : scope,
							(state) => state.entries.find((e) => JSON.parse(e.args).id === item.id),
						)
						if (!durable) expect(item.outcome, `terminal caller ${item.id}`).toBeDefined()
					}
					for (const session of sessions)
						if (!session.closed)
							for (const row of session.q.state().pending) {
								if (row.status !== 'uncertain') {
									const uncertainRows = sessions
										.filter((s) => !s.closed)
										.flatMap((s) => s.q.state().pending)
										.filter((p) => p.status === 'uncertain' && p.args.scope === row.args.scope)
									expect(
										uncertainRows.some(
											(p) =>
												p.id === row.id ||
												(row.status === 'queued' &&
													Number(p.args.id) < Number(row.args.id) &&
													(serverLedger || p.collectionId === row.collectionId)),
										),
										`non-progressing pending ${row.args.id}: ${row.status}`,
									).toBe(true)
								}
								// SAFETY: only model-created records and arguments enter this fixture.
								const durable = await storage.store.outbox!(row.args.scope as string, (state) =>
									state.entries.find((e) => e.id === row.id),
								)
								expect(durable).toBeDefined()
							}
					expect(violations).toEqual([])
					for (const count of effects.values()) expect(count).toBeLessThanOrEqual(1)
				} catch (cause) {
					throw new Error(`${kind} seed=${seed}: ${String(cause)}`, { cause })
				} finally {
					pause?.resolve()
					commit?.release.resolve()
					for (const query of queries) query.answer.resolve(query.value)
					for (let n = 0; n < native.length; n++) resolveCall(n, false)
					await Promise.all(sessions.map((s) => s.q.close()))
					await storage.store.outbox!(scope, (state) => {
						state.entries = []
						state.failed = []
					})
					await storage.store.outbox!(scope + '-other', (state) => {
						state.entries = []
						state.failed = []
					})
				}
				void primary
				void outside
			}
		} finally {
			await storage.cleanup()
		}
		if (!process.env.MODEL_SEED) {
			expect(coverage.calls).toBeGreaterThan(0)
			expect(coverage.reentrant).toBeGreaterThan(0)
			expect(coverage.queries).toBeGreaterThan(0)
			expect(coverage.commits.sent).toBeGreaterThan(0)
			expect(coverage.commits.ack).toBeGreaterThan(0)
			expect(coverage.commits.reject).toBeGreaterThan(0)
		}
		process.stdout.write(JSON.stringify({ kind, count, coverage }) + '\n')
		console.log(
			`delivery model ${kind}: seeds 1..${count}, post-sent/ack/reject commit pauses + 24 random events + bounded open-session progress per seed`,
		)
	}, 90000)

// Keep these same-process logical-command schedules separate from the original
// foreign-owner model above. Presentation can disappear while its caller lives.
// Eight seeds cover every ledger × success × queued combination.
for (const kind of ['memory', 'indexeddb'] as const)
	for (const schedule of ['adoption', 'retirement', 'ack-failure'] as const)
		test(`${kind}: seeded logical lifetime ${schedule}`, async () => {
			const started = performance.now(),
				storage = await testStorage(kind)
			const count = 8
			const coverage = {
				seeds: 0,
				ledger: 0,
				fallback: 0,
				success: 0,
				rejection: 0,
				queued: 0,
				inFlight: 0,
				adopters: 0,
				failures: 0,
				settled: 0,
			}
			try {
				for (let seed = 1; seed <= count; seed++) {
					const choose = random(seed),
						scope = `logical-${schedule}-${seed}`,
						callerOwner = {}
					const serverLedger = seed % 2 === 0,
						success = seed % 4 < 2
					const queued = schedule !== 'ack-failure' && seed % 8 < 4
					let native = deferred<string>()
					const sessions: ReturnType<typeof deliveryQueue>[] = []
					const registry = openedScopeRegistry({
						adapter: storage.store,
						deployment: 'logical-model',
					})
					let calls = 0,
						effects = 0,
						settlements = 0,
						failAck = false,
						failures = 0
					let result: { value: string } | { error: unknown } | undefined
					const expected = `server-result:${scope}`,
						rejection = new Error(`server-rejection:${scope}`)
					await registry.activate(scope)
					const adapter: SyncPersistence =
						schedule === 'retirement'
							? bindScopePersistence(registry.adapter, scope)
							: {
									...storage.store,
									async outbox(s, change, select) {
										return storage.store.outbox!(
											s,
											(state) => {
												const before = state.entries.length,
													answer = change(state)
												if (failAck && before && state.entries.length < before) {
													failAck = false
													failures++
													throw new Error('one-shot acknowledgement unavailable')
												}
												return answer
											},
											select,
										)
									},
								}
					function open(online: boolean, storage = adapter) {
						const q = deliveryQueue({
							storage,
							scope,
							callerOwner,
							serverLedger,
							online: () => online,
							ledger: (action) => action(),
							retryMs: 1,
							execute: (_ref, args) => {
								expect(args.scope).toBe(scope)
								calls++
								return native.promise
							},
						})
						q.register('write', {
							targets: new Set(['rows']),
							activate: (_a, _id, answer) => answer(),
							landed: async () => false,
							confirmed() {},
						})
						sessions.push(q)
						return q
					}
					async function advance(until: () => boolean) {
						for (let n = 0; n < 200 && !until(); n++) await pump()
						expect(until(), `${kind} ${schedule} seed=${seed}: bounded progress`).toBe(true)
					}
					try {
						const original = open(!queued)
						await original.flush()
						void original.enqueue('write', 'model:write', { scope }).then(
							(value) => {
								settlements++
								result = { value: String(value) }
							},
							(error) => {
								settlements++
								result = { error }
							},
						)
						void original.flush().catch(() => {})
						await advance(() => (queued ? original.state().pending.length === 1 : calls === 1))
						for (let n = choose(4); n > 0; n--) await pump()
						await original.close()
						expect(settlements).toBe(0)
						if (schedule === 'retirement') {
							const retiredEpoch = await adapter.scopeEpoch!(scope)
							const receipt = await registry.purgeOtherScopes({ keep: scope + '-other' })
							const retiredEpochAfter = await storage.store.scopeRegistry!.epoch(scope)
							expect(retiredEpochAfter).toBeGreaterThan(retiredEpoch)
							expect(receipt.purged).toContain(scope)
							if (!queued) {
								expect(settlements).toBe(0)
								if (success) {
									effects++
									native.resolve(expected)
								} else native.reject(rejection)
							}
							await advance(() => settlements === 1)
							expect(original.hasCallers()).toBe(false)
							if (queued) {
								expect(result).toHaveProperty('error')
								if (result && 'error' in result)
									expect(result.error).toBeInstanceOf(ScopeRetiredError)
							} else expect(result).toEqual(success ? { value: expected } : { error: rejection })
							expect(calls).toBe(queued ? 0 : 1)
							native = deferred<string>()
							await registry.activate(scope)
							const freshStorage = bindScopePersistence(registry.adapter, scope)
							const fresh = open(true, freshStorage)
							await fresh.flush()
							// A late old-lifetime notification must leave this new queue usable.
							freshStorage.channel!.publish({
								kind: 'retire',
								scope,
								identity: null,
								origin: 'model-stale',
								epoch: retiredEpochAfter,
							})
							for (let n = 0; n < 3; n++) await pump()
							const freshReply = fresh.enqueue('write', 'model:write', { scope })
							await advance(() => calls === (queued ? 1 : 2))
							effects++
							native.resolve(`fresh:${expected}`)
							expect(await freshReply).toBe(`fresh:${expected}`)
						} else {
							if (schedule === 'adoption') {
								const adopters = 1 + choose(2)
								coverage.adopters += adopters
								for (let n = 0; n < adopters; n++)
									void open(true)
										.flush()
										.catch(() => {})
								await advance(() => calls === 1)
							} else failAck = true
							if (success) {
								effects++
								native.resolve(expected)
							} else native.reject(rejection)
							// The native outcome is authoritative even if persistence fails
							// once after presentation closes, with no successor session.
							await advance(() => settlements === 1)
							expect(result).toEqual(success ? { value: expected } : { error: rejection })
							if (schedule === 'ack-failure') {
								await expect
									.poll(
										async () =>
											(await storage.store.outbox!(scope, (state) => state.entries)).length,
										{ interval: 1 },
									)
									.toBe(0)
								expect(failures).toBe(1)
							}
						}
						for (const q of sessions) await q.flush()
						for (let n = 0; n < 3; n++) await pump()
						expect(settlements).toBe(1)
						expect(calls).toBe(schedule === 'retirement' && !queued ? 2 : 1)
						expect(effects).toBe(
							schedule === 'retirement' ? 1 + Number(!queued && success) : Number(success),
						)
						expect(await storage.store.outbox!(scope, (state) => state.entries)).toHaveLength(0)
						coverage.seeds++
						coverage.settled += settlements
						coverage.failures += failures
						coverage[serverLedger ? 'ledger' : 'fallback']++
						coverage[success ? 'success' : 'rejection']++
						coverage[queued ? 'queued' : 'inFlight']++
					} finally {
						native.resolve(expected)
						await Promise.all(sessions.map((q) => q.close()))
						registry.close()
					}
				}
			} finally {
				await storage.cleanup()
				console.log(
					JSON.stringify({ kind, schedule, coverage, durationMs: performance.now() - started }),
				)
			}
		}, 30000)

// Admission and delivery are distinct operations: this model keeps the real SDK
// evidence state machine, while controlling the server outcome after handoff.
// Seeds 0..31 cover every scenario × SDK × ledger × purge combination once.
for (const kind of ['indexeddb'] as const)
	test(`${kind}: seeded fresh confirmation model`, async () => {
		const started = performance.now(),
			storage = await testStorage(kind),
			query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>(
				'fresh-model:rows',
			),
			write = makeFunctionReference<'mutation', { marker: string }, string>('fresh-model:write')
		const coverage = {
			seeds: 0,
			confirms: 0,
			never: 0,
			refused: 0,
			otherIdentity: 0,
			purged: 0,
			quiescent: 0,
			identityChangesAfterStore: 0,
			anonymous: 0,
		}
		try {
			for (let seed = 0; seed < 32; seed++) {
				const choose = random(seed + 1),
					scenario = seed % 4,
					sdk = Math.floor(seed / 4) % 2 ? 'react' : 'simple',
					serverLedger = Math.floor(seed / 8) % 2 === 1,
					purge = Math.floor(seed / 16) % 2 === 1,
					scope = `fresh-${seed}`,
					net = nativeClient(sdk),
					native = deferred<string>(),
					preparation = deferred<void>(),
					verification = deferred<void>()
				let opened = false,
					confirmed = false,
					prepared = false,
					verified = false,
					verifying = false,
					calls = 0,
					effects = 0,
					settlements = 0
				let outcome: { value: string } | { code?: string; error: string } | undefined
				const execute = vi
					.spyOn(net.client, 'mutation')
					.mockImplementation(
						(_ref: Parameters<typeof net.client.mutation>[0], args: DefaultFunctionArgs) => {
							expect(confirmed, `${kind} seed${seed}: no handoff before confirmation`).toBe(true)
							expect(args, `seed${seed}: stored command survives identity changes`).toMatchObject({
								marker: `prediction:${seed}`,
							})
							expect(prepared, `${kind} seed${seed}: no handoff before preparation`).toBe(true)
							expect(
								verified,
								`${kind} seed${seed}: no handoff before authority verification`,
							).toBe(true)
							expect(
								rows.utils.getWriteState().canDeliver,
								`${kind} seed${seed}: handoff requires canDeliver`,
							).toBe(true)
							calls++
							return native.promise
						},
					)
				const kit = createKit({
					client: net.client,
					adapter: {
						...storage.store,
						pending: async (scope) => {
							if (prepared) {
								verifying = true
								await verification.promise
							}
							const markers = await storage.store.pending(scope)
							if (prepared) verified = true
							return markers
						},
					},
					scope,
					serverLedger,
					beforeScope: async (_scope, state) => {
						if (!state.confirmed) return
						confirmed = true
						await preparation.promise
						prepared = true
					},
				})
				const key = JSON.stringify([
					1,
					scope,
					'collection',
					'fresh-model:rows',
					'rows',
					null,
					'',
					'{}',
					true,
				])
				await storage.store.write(scope, key, '[{"_id":"one","name":"saved"}]')
				const rows = kit.collection({
					id: 'rows',
					query,
					mutations: {
						write: {
							mutation: write,
							optimistic: (args, tx) =>
								tx.update('one', (row) => {
									row.name = args.marker
								}),
						},
					},
				})
				const stopWrites = rows.utils.subscribeWrites(() => {
					if (rows.utils.getWriteState().canDeliver) {
						expect(prepared, `seed${seed}: delivery requires completed beforeScope`).toBe(true)
						expect(verified, `seed${seed}: delivery requires authority verification`).toBe(true)
					}
				})
				try {
					await rows.preload()
					const reply = rows.mutations.write({ marker: `prediction:${seed}` })
					void reply.then(
						(value) => {
							settlements++
							outcome = { value }
						},
						(error: Error & { code?: string }) => {
							settlements++
							outcome = { error: error.message, code: error.code }
						},
					)
					await reply.stored
					await rows.utils.flushWrites()
					expect(
						await storage.store.outbox!(scope, (state) => state.entries.length),
						`${kind} seed${seed}: admit before confirmation`,
					).toBe(1)
					expect(settlements).toBe(0)
					expect(rows.toArray[0].name).toBe(`prediction:${seed}`)
					for (let n = 0; n < 1 + choose(4); n++) {
						await rows.utils.flushWrites()
						await rows.utils.resumeWrites()
						await pump()
						expect(calls).toBe(0)
					}
					// An outstanding anonymous response while the first token fetch is
					// pending must not promote the provisional viewer to confirmation.
					net.open()
					opened = true
					const firstToken = deferred<string | null>()
					net.client.setAuth(
						() => firstToken.promise,
						() => {},
					)
					const marker = `refusal:${JSON.stringify([scope, 'fresh-model:rows', {}])}`
					await storage.store.mark(scope, marker)
					const snapshot = await storage.store.read(scope, key)
					net.transition(
						net.adds().at(-1)!.queryId,
						seed % 3 === 2 ? 'failure' : 'success',
						seed % 3 === 1 ? [] : [{ _id: 'anonymous', name: 'anonymous' }],
					)
					for (let n = 0; n < 2 + choose(8); n++) await pump()
					expect(calls, `seed${seed}: anonymous handoff`).toBe(0)
					expect(confirmed, `seed${seed}: anonymous confirmed preparation`).toBe(false)
					expect(await storage.store.read(scope, key), `seed${seed}: anonymous snapshot`).toBe(
						snapshot,
					)
					expect(
						await storage.store.pending(scope),
						`seed${seed}: anonymous refusal clear`,
					).toContain(marker)
					coverage.anonymous++
					if (scenario === 1) {
						coverage.never++
						if (purge) {
							await kit.purge()
							coverage.purged++
							await expect.poll(() => settlements).toBe(1)
							expect(outcome).toMatchObject({ code: 'WRITES_PURGED' })
						} else {
							await kit.close()
							await expect.poll(() => settlements).toBe(1)
							expect(outcome).toMatchObject({ code: 'WRITE_STORED_ON_CLOSE' })
							expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(1)
						}
					} else {
						if (scenario === 2) {
							coverage.refused++
							// Authentication refusal leaves the provisional scope. The command
							// is neither transferred to another scope nor declared failed.
							await kit.setScope(null)
							expect(rows.size).toBe(0)
							expect(settlements).toBe(0)
							expect(calls).toBe(0)
							expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(1)
							await kit.setScope(scope)
							void rows.preload().catch(() => {})
						} else if (scenario === 3) coverage.otherIdentity++
						else coverage.confirms++
						await pump()
						net.client.setAuth(
							async () => (scenario === 3 ? 'host-token-B' : 'host-token-A'),
							() => {},
						)
						await pump()
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
						await expect.poll(() => confirmed).toBe(true)
						// Let all old drain requests finish behind the closed preparation gate.
						// A host flush/retry here would conceal a missing permitting-edge wake.
						for (let n = 0; n < 1 + choose(16); n++) await pump()
						expect(calls).toBe(0)
						expect(rows.utils.getWriteState().canDeliver).toBe(false)
						const refreshIdentity = seed % 8 === 0
						if (refreshIdentity) {
							net.client.setAuth(
								async () => `refreshed-token-${seed}`,
								() => {},
							)
							await pump()
						}
						preparation.resolve()
						if (refreshIdentity) {
							for (let n = 0; n < 2 + choose(8); n++) await pump()
							net.transition(net.adds().at(-1)!.queryId, 'success', [], undefined, true)
						}
						await expect.poll(() => verifying).toBe(true)
						expect(rows.utils.getWriteState().canDeliver).toBe(false)
						expect(calls).toBe(0)
						verification.resolve()
						// Activation, rather than displayed live rows, is the permitting edge.
						// No app flush, retry, resume or setScope drives this wake.
						await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
						expect(verified).toBe(true)
						expect(rows.utils.getState().status).toBe('live')
						expect(rows.utils.getWriteState()).toMatchObject({
							online: true,
							canDeliver: true,
							held: false,
						})
						// Quiescent invariant: queued + online + current evidence + completed
						// preparation + no hold must reach handoff without another host command.
						if (refreshIdentity) {
							expect(settlements, `seed${seed}: stored caller remains pending`).toBe(0)
							coverage.identityChangesAfterStore++
						}
						await expect.poll(() => calls).toBe(1)
						coverage.quiescent++
						effects++
						native.resolve(`result:${seed}`)
						await expect.poll(() => settlements).toBe(1)
						expect(outcome).toEqual({ value: `result:${seed}` })
						await rows.utils.flushWrites()
						expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(0)
					}
					for (let n = 0; n < 3; n++) await pump()
					expect(settlements).toBe(1)
					expect(calls).toBeLessThanOrEqual(1)
					expect(effects).toBe(scenario === 1 ? 0 : 1)
					if (outcome && 'code' in outcome && outcome.code === 'WRITES_PURGED')
						expect(effects).toBe(0)
					coverage.seeds++
				} finally {
					stopWrites()
					verification.resolve()
					preparation.resolve()
					native.resolve(`result:${seed}`)
					await kit.close().catch(() => {})
					if (!opened) net.open()
					await net.client.close()
					execute.mockRestore()
				}
			}
			expect(coverage.identityChangesAfterStore).toBe(4)
		} finally {
			await storage.cleanup()
			console.log(
				JSON.stringify({
					kind,
					freshConfirmation: coverage,
					durationMs: performance.now() - started,
				}),
			)
		}
	}, 60000)

for (const kind of ['indexeddb'] as const)
	test(`${kind}: seeded mutation during confirmed preparation model`, async () => {
		const storage = await testStorage(kind)
		const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>(
			'preparation-model:rows',
		)
		const write = makeFunctionReference<'mutation', { name: string }, string>(
			'preparation-model:write',
		)
		let completed = 0
		try {
			for (let seed = 1; seed <= 4; seed++) {
				const choose = random(seed),
					scope = `preparing-${seed}`
				const net = nativeClient(seed % 2 ? 'simple' : 'react')
				const registry = openedScopeRegistry({ adapter: storage.store, deployment: 'test' })
				const gate = deferred<void>(),
					native = deferred<string>()
				let preparing = false,
					active = false,
					calls = 0,
					effects = 0,
					settlements = 0
				let outcome: string | undefined
				const execute = vi.spyOn(net.client, 'mutation').mockImplementation(() => {
					expect(active, `seed${seed}: active epoch before handoff`).toBe(true)
					expect(
						rows.utils.getWriteState().canDeliver,
						`seed${seed}: handoff agrees with caller state`,
					).toBe(true)
					calls++
					effects++
					return native.promise
				})
				const kit = createKit({
					client: net.client,
					adapter: registry.adapter,
					scope,
					serverLedger: seed % 4 < 2,
					beforeScope: async (_, state) => {
						if (!state.confirmed) return
						preparing = true
						await gate.promise
						await registry.activate(scope)
						active = true
					},
				})
				const key = JSON.stringify([
					1,
					scope,
					'collection',
					'preparation-model:rows',
					'rows',
					null,
					'',
					'{}',
					true,
				])
				await storage.store.write(scope, key, '[{"_id":"one","name":"saved"}]')
				const rows = kit.collection({
					id: 'rows',
					query,
					mutations: {
						write: {
							mutation: write,
							optimistic: (args, tx) =>
								tx.update('one', (row) => {
									row.name = args.name
								}),
						},
					},
				})

				try {
					await rows.preload()
					net.open()
					net.client.setAuth(
						async () => `token-${seed}`,
						() => {},
					)
					await pump()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
					await expect.poll(() => preparing).toBe(true)
					const reply = rows.mutations.write({ name: `prediction-${seed}` })
					let stored = false
					void reply.stored.then(() => {
						stored = true
					})
					void reply.then(
						(value) => {
							outcome = value
							settlements++
						},
						() => {
							settlements++
						},
					)
					expect(rows.toArray.map((row) => row.name)).toEqual([`prediction-${seed}`])
					for (let n = 0; n < 2 + choose(8); n++) {
						await pump()
						expect(calls).toBe(0)
						expect(stored).toBe(false)
						expect(settlements).toBe(0)
						expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(0)
					}
					await registry.purgeOtherScopes({ keep: 'other' })
					gate.resolve()
					await kit.setScope(scope)
					await reply.stored
					expect(await storage.store.scopeRegistry!.epoch(scope)).toBeGreaterThan(0)
					expect(settlements).toBe(0)
					if (!calls)
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
					await expect.poll(() => calls).toBe(1)
					native.resolve(`result-${seed}`)
					await expect.poll(() => settlements).toBe(1)
					expect(outcome).toBe(`result-${seed}`)
					await rows.utils.flushWrites()
					for (let n = 0; n < 2 + choose(8); n++) await pump()
					expect(calls).toBe(1)
					expect(effects).toBe(1)
					expect(settlements).toBe(1)
					expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(0)
					completed++
				} finally {
					gate.resolve()
					native.resolve(`result-${seed}`)
					await kit.close().catch(() => {})
					await net.client.close()
					execute.mockRestore()
					registry.close()
				}
			}
			expect(completed).toBe(4)
		} finally {
			await storage.cleanup()
		}
	}, 15000)

// Commands held by ENGINE keep the identity applied at issue, even when the
// host confirms the replacement token under the same scope name.
type HeldAdmissionOutcome = (Error & { code?: string }) | 'unexpected success' | 'unexpected stored'
for (const kind of ['indexeddb'] as const)
	test(`${kind}: seeded identity replacement while held ENGINE model`, async () => {
		const storage = await testStorage(kind)
		const query = makeFunctionReference<'query', {}, { _id: string }[]>('held-model:rows')
		const write = makeFunctionReference<'mutation', { marker: string }, string>('held-model:write')
		let completed = 0
		try {
			for (let seed = 0; seed < 8; seed++) {
				const choose = random(seed + 71),
					sdk = seed % 2 ? 'react' : 'simple',
					scope = `held-identity-${seed}`,
					net = nativeClient(sdk),
					gate = deferred<void>(),
					native = deferred<string>()
				let preparing = false,
					prepared = false,
					calls = 0,
					settlements = 0,
					storedSettlements = 0,
					outcome: HeldAdmissionOutcome | undefined,
					storedOutcome: HeldAdmissionOutcome | undefined
				const execute = vi
					.spyOn(net.client, 'mutation')
					.mockImplementation(
						(_ref: Parameters<typeof net.client.mutation>[0], args: DefaultFunctionArgs) => {
							expect(
								args,
								`${kind} seed${seed}: no held command handoff under replacement`,
							).toMatchObject({ marker: `current:${seed}` })
							expect(prepared, `seed${seed}: preparation before handoff`).toBe(true)
							expect(rows.utils.getWriteState().canDeliver).toBe(true)
							calls++
							return native.promise
						},
					)
				const kit = createKit({
					client: net.client,
					adapter: storage.store,
					scope,
					serverLedger: Math.floor(seed / 2) % 2 === 1,
					beforeScope: async (_, state) => {
						if (!state.confirmed) return
						preparing = true
						await gate.promise
						prepared = true
					},
				})
				const key = JSON.stringify([
					1,
					scope,
					'collection',
					'held-model:rows',
					'rows',
					null,
					'',
					'{}',
					true,
				])
				await storage.store.write(scope, key, '[{"_id":"saved"}]')
				const rows = kit.collection({ id: 'rows', query, mutations: { write } })
				try {
					await rows.preload()
					net.open()
					net.client.setAuth(
						async () => `A:${seed}`,
						() => {},
					)
					await pump()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
					await expect.poll(() => preparing).toBe(true)
					const held = rows.mutations.write({ marker: `held:${seed}` })
					void held.then(
						() => {
							settlements++
							outcome = 'unexpected success'
						},
						(error: Error & { code?: string }) => {
							settlements++
							outcome = error
						},
					)
					void held.stored.then(
						() => {
							storedSettlements++
							storedOutcome = 'unexpected stored'
						},
						(error: Error & { code?: string }) => {
							storedSettlements++
							storedOutcome = error
						},
					)
					for (let n = 0; n < 1 + choose(8); n++) await pump()
					expect(settlements).toBe(0)
					expect(storedSettlements).toBe(0)
					net.client.setAuth(
						async () => `B:${seed}`,
						() => {},
					)
					for (let n = 0; n < 1 + choose(8); n++) await pump()
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'replacement' }])
					if (Math.floor(seed / 4) % 2) {
						net.client.setAuth(
							async () => `A:${seed}`,
							() => {},
						)
						for (let n = 0; n < 1 + choose(8); n++) await pump()
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'returned' }])
					}
					expect(calls).toBe(0)
					expect(settlements).toBe(0)
					expect(storedSettlements).toBe(0)
					expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(0)
					gate.resolve()
					await expect.poll(() => [settlements, storedSettlements]).toEqual([1, 1])
					expect(outcome).toMatchObject({ code: 'VIEWER_UNCONFIRMED' })
					expect(storedOutcome).toMatchObject({ code: 'VIEWER_UNCONFIRMED' })
					expect(calls).toBe(0)
					expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(0)
					await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
					const current = rows.mutations.write({ marker: `current:${seed}` })
					void current.catch(() => {})
					await expect.poll(() => calls).toBe(1)
					native.resolve(`result:${seed}`)
					await expect(current).resolves.toBe(`result:${seed}`)
					await rows.utils.flushWrites()
					for (let n = 0; n < 1 + choose(8); n++) await pump()
					expect([settlements, storedSettlements, calls]).toEqual([1, 1, 1])
					expect(await storage.store.outbox!(scope, (state) => state.entries.length)).toBe(0)
					completed++
				} finally {
					gate.resolve()
					native.resolve(`result:${seed}`)
					await kit.close().catch(() => {})
					await net.client.close()
					execute.mockRestore()
				}
			}
			expect(completed).toBe(8)
		} finally {
			await storage.cleanup()
			console.log(JSON.stringify({ kind, heldIdentityReplacement: { completed } }))
		}
	}, 30000)

// Each SDK runs once, on a different durable adapter.
for (const [sdk, kind] of [
	['simple', 'indexeddb'],
	['react', 'node'],
] as const)
	test(`${sdk}/${kind}: seeded refusal reopen model never publishes or saves without newer server evidence`, async () => {
		const storage = await testStorage(kind)
		try {
			for (let seed = 1; seed <= 4; seed++) {
				const net = nativeClient(sdk),
					scope = `refusal-model-${seed}`
				const channel = createMemoryInvalidationChannel()
				const query = makeFunctionReference<'query', {}, { _id: string }[]>('model:refused-rows')
				const marker = refusalIdentity(scope, 'model:refused-rows', {})
				const off =
					'onUpdate' in net.client
						? net.client.onUpdate(
								query,
								{},
								() => {},
								() => {},
							)
						: net.client.watchQuery(query, {}).onUpdate(() => {})
				let kit = createKit({
					auth: false,
					client: net.client,
					scope,
					adapter: storage.store,
					channel,
				})
				let rows = kit.collection({ id: 'rows', query })
				let server = 0,
					deniedAt = -1
				const choose = random(seed)
				try {
					const ready = rows.preload()
					net.open()
					const id = net.adds()[0]!.queryId
					net.transition(id, 'success', [{ _id: 'private' }])
					await ready
					await rows.utils.awaitSync()
					for (let step = 0; step < 16; step++) {
						const event = step === 0 ? 0 : step === 1 ? 3 : step === 2 ? 5 : choose(7)
						if (event === 0) {
							deniedAt = server
							channel.publish({
								scope,
								origin: 'model-peer',
								kind: 'invalidate',
								identity: marker,
							})
						} else if (event === 1) {
							await kit.setScope(null)
							await kit.setScope(scope)
						} else if (event === 2) {
							await kit.close()
							kit = createKit({
								auth: false,
								client: net.client,
								scope,
								adapter: storage.store,
								channel,
							})
							rows = kit.collection({ id: 'rows', query })
							void rows.preload().catch(() => {})
						} else if (event === 3) {
							server++
							net.transition(id, 'success', [{ _id: 'private' }])
							await expect.poll(() => rows.toArray.length).toBe(1)
							await rows.utils.awaitSync()
						} else if (event === 5) {
							await kit.setScope(null)
							deniedAt = server
							await storage.store.mark(scope, marker)
							await kit.setScope(scope)
						} else if (event === 6) {
							await kit.setScope(null)
							server++
							net.transition(id, 'success', [{ _id: 'private' }])
							await new Promise((resolve) => setTimeout(resolve, 20))
							deniedAt = server
							await storage.store.mark(scope, marker)
							await kit.setScope(scope)
						} else recheckClient(net.client)
						await new Promise((resolve) => setTimeout(resolve, 20))
						if (deniedAt === server) {
							expect(rows.toArray, `seed=${seed} step=${step} event=${event}`).toEqual([])
							// Memory is cleared synchronously; the disk clear is queued behind the marker
							// write, so a loaded machine may need longer than the settle delay above.
							await expect
								.poll(() => storage.store.pending(scope), { timeout: 10_000 })
								.toContain(marker)
							await expect.poll(() => storage.store.entries(scope), { timeout: 10_000 }).toEqual([])
						}
					}
				} finally {
					await kit.close()
					off()
					await net.client.close()
				}
			}
		} finally {
			await storage.cleanup()
		}
	})
