// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue } from '../src/sync/delivery'
import type { SyncPersistence } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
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
for (const kind of storageKinds)
	test(`${kind}: seeded delivery model`, async () => {
		const storage = await testStorage(kind),
			count = kind === 'memory' ? 2048 : 64
		const coverage = {
			calls: 0,
			queries: 0,
			reentrant: 0,
			storagePauses: 0,
			events: Array.from({ length: 18 }, () => 0),
		}
		try {
			for (let seed = 1; seed <= count; seed++) {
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
					answer: ReturnType<typeof deferred<null>>
				}[] = []
				const queries: {
					value: boolean | undefined
					answer: ReturnType<typeof deferred<boolean | undefined>>
				}[] = []
				const work: Promise<unknown>[] = [],
					issued: { id: number; settled: boolean }[] = []
				let pause: ReturnType<typeof deferred<void>> | undefined,
					nextId = 0
				const adapter: SyncPersistence = {
					...storage.store,
					async outbox(s, change, select) {
						const waiting = pause
						if (waiting) await waiting.promise
						return storage.store.outbox!(s, change, select)
					},
				}
				const sessions: {
					q: ReturnType<typeof deliveryQueue>
					online: boolean
					closed: boolean
					purging: boolean
					hook?: 'purge' | 'close' | 'discard'
				}[] = []
				const spawn = (promise: Promise<unknown>) => {
					work.push(promise.catch(() => {}))
				}
				function resolveCall(index: number, success: boolean) {
					const call = native[index]
					if (!call || call.done) return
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
						call.answer.resolve(null)
					} else call.answer.reject(new Error('controlled transport rejection'))
				}
				function open(s: string) {
					const index = sessions.length
					const session = {
						online: true,
						closed: false,
						purging: false,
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
								if (engine.seq < (attempts.get(engine.clientId) ?? 0)) violations.push('ledger sequence out of order')
								attempts.set(engine.clientId, engine.seq)
							}
							const answer = deferred<null>()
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
									value = choose(4) === 0 ? undefined : rows.has(args.id)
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
				const enqueue = (index: number) => {
					const session = sessions[index]
					if (session.closed || session.purging) return
					const item = { id: ++nextId, settled: false }
					issued.push(item)
					spawn(
						session.q
							.enqueue(choose(2) ? 'a' : 'b', 'model:write', {
								id: item.id,
								scope: index === 2 ? scope + '-other' : scope,
							})
							.then(
								() => {
									item.settled = true
								},
								() => {
									item.settled = true
								},
							),
					)
				}
				try {
					await Promise.all(sessions.map((s) => s.q.flush()))
					enqueue(0)
					enqueue(2)
					for (let step = 0; step < 24; step++) {
						const index = choose(3),
							session = sessions[index],
							q = session.q,
							event = choose(18)
						coverage.events[event]++
						if (event < 3) enqueue(index)
						else if (event === 3) {
							session.online = !session.online
							q.changed()
						} else if (event === 4 && !session.closed) q.hold()
						else if (event === 5 && !session.closed) spawn(q.resume())
						else if (event === 6 && !session.closed && !session.purging) {
							session.purging = true
							spawn(
								q.purge().finally(() => {
									session.purging = false
								}),
							)
						} else if (event === 7) {
							const row = q.state().pending[0]
							if (row) spawn(q.discardWrite(row.id))
						} else if (event === 8) {
							const row = q.state().pending.find((w) => w.status === 'uncertain')
							if (row) {
								// SAFETY: this fixture constructs every record and argument with this shape.
								spawn(q.retryWrite(row.id))
							}
						} else if (event === 9) resolveCall(choose(native.length || 1), choose(3) !== 0)
						else if (event === 10) {
							const query = queries.shift()
							if (query) query.answer.resolve(query.value)
						} else if (event === 11 && !session.closed)
							session.hook = (['purge', 'close', 'discard'] as const)[choose(3)]
						else if (event === 12 && !pause) {
							pause = deferred<void>()
							coverage.storagePauses++
						} else if (event === 13 && pause) {
							pause.resolve()
							pause = undefined
						} else if (event === 14 && !session.closed) {
							session.closed = true
							spawn(q.close())
							for (let n = 0; n < native.length; n++)
								if (native[n].session === index) resolveCall(n, false)
						} // Platform death: no outstanding call can later commit.
						else if (event === 15)
							spawn(
								storage.store.outbox!(scope, (state) => {
									for (const row of state.entries) row.leaseUntil = 0
								}).then(() => peer.q.retry()),
							)
						else if (event === 16 && !session.closed) spawn(q.flush())
						// event 17 deliberately leaves native calls unresolved (including a suspended owner).
						for (let turn = 0; turn < (kind === 'indexeddb' ? 12 : 2); turn++) await pump()
						expect(violations).toEqual([])
						for (const item of issued) {
							expect(effects.get(item.id) ?? 0).toBeLessThanOrEqual(1)
							if (!item.settled)
								expect(
									sessions.some((s) => s.q.state().pending.some((w) => w.args.id === item.id)),
								).toBe(true)
						}
					}
					pause?.resolve()
					pause = undefined
					for (const query of queries.splice(0)) query.answer.resolve(query.value)
					// Stop production before releasing abandoned transports. Close must interrupt waits.
					for (const session of sessions) {
						session.closed = true
						spawn(session.q.close())
					}
					for (let n = 0; n < native.length; n++) resolveCall(n, false)
					await Promise.all(work)
					expect(issued.every((w) => w.settled)).toBe(true)
				} catch (cause) {
					throw new Error(`${kind} seed=${seed}: ${String(cause)}`, { cause })
				} finally {
					pause?.resolve()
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
		expect(coverage.calls).toBeGreaterThan(0)
		expect(coverage.reentrant).toBeGreaterThan(0)
		expect(coverage.queries).toBeGreaterThan(0)
		expect(coverage.events.every((n) => n > 0)).toBe(true)
		process.stdout.write(JSON.stringify({ kind, count, coverage }) + '\n')
		console.log(
			`delivery model ${kind}: seeds 1..${count}, 24 random events + admission/teardown per seed`,
		)
	}, 30000)
