// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-chained-type-assertions, typescript/no-this-alias -- The inert wire erases only WebSocket construction and query payloads; the installed SDK owns request state and settlement. */
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { restartClientQueries } from '../src/sync/client'
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { convexToJson, type Value } from 'convex/values'

const query = makeFunctionReference<'query', {}, { _id: string; n: number }[]>('replay-model:rows')
const mutation = makeFunctionReference<'mutation', { n: number }, string>('replay-model:write')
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
type ReplayAcknowledgement = { _sync: string; clientId: string; seq: number; result?: Value }
interface Observed {
	count: number
	value?: unknown
	error?: unknown
}
function observe(promise: Promise<unknown>) {
	const result: Observed = { count: 0 }
	void promise.then(
		(value) => {
			result.count++
			result.value = value
		},
		(error) => {
			result.count++
			result.error = error
		},
	)
	return result
}
async function until(predicate: () => boolean, description: string) {
	for (let tick = 0; tick < 400 && !predicate(); tick++) {
		await pump()
		if (tick % 10 === 0) await vi.advanceTimersByTimeAsync(10)
	}
	expect(predicate(), description).toBe(true)
}
for (const sdk of ['simple', 'react'] as const)
	for (const serverLedger of [false, true])
		for (const tabs of [1, 2])
			test(`${sdk}: ${tabs} tab ledger=${serverLedger} seeded native replay settles real callers`, async () => {
				const count = Number(process.env.REPLAY_COUNT ?? 32),
					coverage = {
						seeds: 0,
						plainDrops: 0,
						recoveryRestarts: 0,
						replays: 0,
						applied: 0,
						callers: 0,
						lateReplies: 0,
						stranded: 0,
						forcedRetirements: 0,
						ledgerAcks: 0,
						exactAcks: 0,
						unknownAcks: 0,
					}
				try {
					for (
						let seed = Number(process.env.REPLAY_SEED ?? 1);
						seed <= (process.env.REPLAY_SEED ? Number(process.env.REPLAY_SEED) : count);
						seed++
					) {
						const choose = random(seed),
							adapter = memoryAdapter(),
							channel = createMemoryInvalidationChannel()
						vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
						const sessions = Array.from({ length: tabs }, () => {
							const net = replayClient(sdk)
							const kit = createKit({
								client: net.client,
								scope: 'replay',
								auth: false,
								adapter: { ...adapter },
								channel,
								serverLedger,
							})
							const rows = kit.collection({
								id: 'rows',
								query,
								mutations: {
									write: {
										mutation,
										optimistic: (args, tx) =>
											tx.update('one', (row) => {
												row.n = args.n
											}),
										landed: (args, rows) => rows.some((row) => row.n >= args.n),
									},
								},
							})
							return { net, kit, rows, opened: 0 }
						})
						let applied = 0,
							serverN = 0,
							serverTimestamp = 1
						const commitTimes = new Map<string, number>()
						const applications = new Set<string>(),
							originalIds: number[] = []
						function apply(tab: number) {
							for (const message of sessions[tab]!.net.mutations()) {
								const key = `${tab}:${message.requestId}`
								if (applications.has(key)) continue
								applications.add(key)
								applied++
								commitTimes.set(key, ++serverTimestamp)
								// SAFETY: all wire writes in this fixture have the same declared n argument.
								const wire = message as typeof message & { args: { n: number }[] }
								serverN = Math.max(serverN, wire.args[0]!.n)
							}
						}
						function answer(tab: number) {
							const { net } = sessions[tab]!
							const removed = new Set(net.removes().map((entry) => entry.queryId))
							const ids = new Set(
								net
									.adds()
									.map((entry) => entry.queryId)
									.filter((id) => !removed.has(id)),
							)
							for (const id of ids)
								net.transition(
									id,
									'success',
									[{ _id: 'one', n: serverN }],
									undefined,
									false,
									Math.max(net.tick() + 1, serverTimestamp),
								)
						}
						try {
							for (const session of sessions) {
								void session.rows.preload().catch(() => {})
								await pump()
								session.net.open()
								session.opened = session.net.connections()
							}
							for (let tab = 0; tab < tabs; tab++) {
								answer(tab)
								await until(
									() => sessions[tab]!.rows.utils.getState().status === 'live',
									`seed${seed}: tab${tab} live`,
								)
							}
							const owner = sessions[0]!
							const reply = owner.rows.mutations.write({ n: 1 })
							const caller = observe(reply),
								stored = observe(reply.stored)
							await until(
								() => owner.net.mutations().length === 1,
								`seed${seed}: real kit wire handoff`,
							)
							const plain = observe(owner.net.client.mutation(mutation, { n: 2 }))
							await until(
								() => owner.net.mutations().length === 2,
								`seed${seed}: plain wire handoff`,
							)
							originalIds.push(...owner.net.mutations().map((message) => message.requestId!))
							apply(0)
							expect(stored.count).toBe(1)
							expect(caller.count).toBe(0)
							for (let tick = 0; tick < choose(12); tick++) await pump()
							// Server committed both requests, but both response frames are dropped.
							if (seed % 2) {
								owner.net.disconnect()
								coverage.plainDrops++
							} else {
								expect(restartClientQueries(owner.net.client)).toBe(true)
								coverage.recoveryRestarts++
							}
							for (let tick = 0; tick < 20 && owner.net.connections() === owner.opened; tick++)
								await vi.advanceTimersByTimeAsync(500)
							expect(owner.net.connections(), `seed${seed}: socket replacement`).toBeGreaterThan(
								owner.opened,
							)
							await owner.net.reconnect()
							owner.opened = owner.net.connections()
							for (let tick = 0; tick < 1 + choose(12); tick++) await pump()
							await until(
								() => owner.net.mutations().length >= 2,
								`seed${seed}: SDK resends requests`,
							)
							expect(
								owner.net
									.mutations()
									.slice(0, 2)
									.map((message) => message.requestId),
							).toEqual(originalIds)
							coverage.replays += 2
							apply(0)
							// Commit timestamps belong to the original applications, never the replay.
							// A late reply must settle even when the query set already passed that stamp.
							const forcedRetirement = tabs === 2 && seed % 4 === 3
							const late = seed % 4 === 1 || forcedRetirement
							owner.net.resolveMutation(originalIds[1], commitTimes.get(`0:${originalIds[1]}`)!)
							const ackResult = seed % 3 === 0 ? 'exact' : seed % 3 === 1 ? 'legacy' : 'oversize'
							function answerKitReplay() {
								if (serverLedger) {
									owner.net.acknowledgeMutation(originalIds[0]!, ackResult)
									coverage.ledgerAcks++
									if (ackResult === 'exact') coverage.exactAcks++
									else coverage.unknownAcks++
								} else
									owner.net.resolveMutation(originalIds[0], commitTimes.get(`0:${originalIds[0]}`)!)
							}
							if (!late) answerKitReplay()
							for (let tab = 0; tab < tabs; tab++) answer(tab)
							for (let tick = 0; tick < 1 + choose(12); tick++) await pump()
							if (forcedRetirement) {
								// Forced peer-retirement seam: do not claim natural landed
								// recovery generated this state. No caller is settled here.
								await adapter.outbox!('replay', (state) => {
									for (const row of state.entries) row.settled = { at: Date.now(), unknown: true }
								})
								const resumed = observe(owner.rows.utils.resumeWrites())
								await vi.advanceTimersByTimeAsync(250)
								await until(
									() => owner.rows.utils.getWriteState().pendingCount > 0,
									`seed${seed}: retired queue still exposes unresolved caller`,
								)
								expect(caller.count).toBe(0)
								expect(resumed.error).toBeUndefined()
								coverage.forcedRetirements++
							}
							if (late) {
								coverage.lateReplies++
								answerKitReplay()
							}
							// No later server transition is sent in the late-reply branch.
							for (let tick = 0; tick < 40; tick++) await pump()
							await vi.advanceTimersByTimeAsync(750)
							if (!late) for (let tab = 0; tab < tabs; tab++) answer(tab)
							for (let tick = 0; tick < 40; tick++) await pump()
							if (caller.count !== 1) coverage.stranded++
							const diagnostic = JSON.stringify({
								seed,
								sdk,
								tabs,
								serverLedger,
								caller: { ...caller },
								plain: { ...plain },
								state: owner.rows.utils.getWriteState(),
							})
							if (serverLedger && ackResult !== 'exact') {
								expect.soft(caller.count, diagnostic).toBe(1)
								expect
									.soft(caller.error, diagnostic)
									.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
							} else
								expect
									.soft({ ...caller }, diagnostic)
									.toEqual({ count: 1, value: `server-result:${originalIds[0]}` })
							expect
								.soft({ ...plain }, diagnostic)
								.toEqual({ count: 1, value: `server-result:${originalIds[1]}` })
							if (caller.count === 1)
								await until(
									() => owner.rows.utils.getWriteState().pendingCount === 0,
									`seed${seed}: durable retirement`,
								)
							expect(applied).toBe(2)
							coverage.seeds++
							coverage.applied += applied
							coverage.callers += 2
						} finally {
							for (const session of sessions) {
								await session.kit.close().catch(() => {})
								const closing = session.net.client.close()
								if (session.net.connections() > session.opened) session.net.open()
								await closing
							}
							const timers = vi.getTimerCount()
							vi.useRealTimers()
							expect(timers).toBe(0)
						}
					}
				} finally {
					console.log(JSON.stringify({ sdk, tabs, serverLedger, nativeReplaySettlement: coverage }))
				}
			}, 60000)

/** Real SDK state machine with only WebSocket delivery controlled. */
function replayClient(kind: 'simple' | 'react') {
	let socket!: Socket
	let disconnected: Socket | undefined
	let connections = 0
	type Add = {
		type: string
		queryId: number
		args: {
			paginationOpts?: { id?: number; cursor: string | null; numItems: number; endCursor?: string }
		}[]
	}
	type Message = {
		requestId?: number
		baseVersion?: number
		type: string
		newVersion: number
		modifications: Add[]
	}
	class Socket {
		onopen?: () => void
		onmessage?: (event: { data: string }) => void
		onclose?: (event: { reason: string; code: number }) => void
		readyState = 1
		sent: Message[] = []
		constructor() {
			connections++
			socket = this
		}
		send(value: string) {
			this.sent.push(JSON.parse(value))
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ reason: '', code: 1000 }))
		}
	}
	// SAFETY: the fixture implements the WebSocket methods used by the SDK.
	const options = {
		webSocketConstructor: Socket as unknown as typeof WebSocket,
		logger: false as const,
		unsavedChangesWarning: false,
	}
	const client =
		kind === 'simple'
			? new ConvexClient('https://test.convex.cloud', options)
			: new ConvexReactClient('https://test.convex.cloud', options)
	let version = { querySet: 0, identity: 0, ts: timestamp(0) }
	let tick = 0
	return {
		client,
		connections: () => connections,
		tick: () => tick,
		open: () => socket?.onopen?.(),
		disconnect() {
			disconnected = socket
			socket.readyState = 3
			socket.onclose?.({ reason: '', code: 1006 })
		},
		async reconnect() {
			for (let i = 0; socket === disconnected && i < 500; i++)
				await new Promise((resolve) => setTimeout(resolve, 10))
			if (socket === disconnected) throw new Error('Native SDK did not reconnect')
			version = { querySet: 0, identity: 0, ts: timestamp(0) }
			socket.onopen?.()
		},
		adds: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications)
				.filter((m) => m.type === 'Add'),
		mutations: () => socket.sent.filter((m) => m.type === 'Mutation'),
		resolveMutation(requestId?: number, commitTick = tick + 1) {
			const message = socket.sent
				.filter((m) => m.type === 'Mutation')
				.findLast((m) => requestId === undefined || m.requestId === requestId)!
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'MutationResponse',
					requestId: message.requestId,
					success: true,
					result: `server-result:${message.requestId}`,
					ts: timestamp(commitTick),
					logLines: [],
				}),
			})
		},
		acknowledgeMutation(requestId: number, mode: 'exact' | 'legacy' | 'oversize') {
			// SAFETY: the fixture only sends mutations with this Convex argument envelope.
			const message = socket.sent.findLast(
				(m) => m.type === 'Mutation' && m.requestId === requestId,
			)! as Message & { args: { _sync: { clientId: string; seq: number } }[] }
			const data: ReplayAcknowledgement = {
				_sync: 'already-applied',
				...message.args[0]!._sync,
			}
			if (mode !== 'legacy')
				data.result = mode === 'exact' ? `server-result:${requestId}` : 'x'.repeat(8193)
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'MutationResponse',
					requestId,
					success: false,
					result: 'Server Error Uncaught ConvexError: already-applied',
					errorData: convexToJson(data),
					logLines: [],
				}),
			})
		},
		rejectMutation() {
			const message = socket.sent.filter((m) => m.type === 'Mutation').at(-1)!
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'MutationResponse',
					requestId: message.requestId,
					success: false,
					result: 'rejected',
					logLines: [],
				}),
			})
		},
		removes: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications)
				.filter((m) => m.type === 'Remove'),
		transition(
			queryId: number,
			outcome: 'failure' | 'success',
			value: unknown = [],
			errorData: Value = { code: 'FORBIDDEN' },
			unchanged = false,
			atTick = tick + 1,
		) {
			tick = atTick
			const endVersion = {
				querySet: socket.sent.filter((m) => m.type === 'ModifyQuerySet').at(-1)!.newVersion,
				identity:
					(socket.sent.filter((m) => m.type === 'Authenticate').at(-1)?.baseVersion ?? -1) + 1,
				ts: timestamp(tick),
			}
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'Transition',
					startVersion: version,
					endVersion,
					modifications: unchanged
						? []
						: [
								outcome === 'failure'
									? {
											type: 'QueryFailed',
											queryId,
											errorMessage: 'server refused',
											errorData: convexToJson(errorData),
											logLines: [],
											journal: null,
										}
									: { type: 'QueryUpdated', queryId, value, logLines: [], journal: null },
							],
				}),
			})
			version = endVersion
		},
	}
}
function timestamp(n: number) {
	return btoa(String.fromCharCode(n & 255, 0, 0, 0, 0, 0, 0, 0))
}

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: replay reply after an already-observed commit timestamp settles without another transition`, async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		const net = replayClient(sdk),
			adapter = memoryAdapter()
		const kit = createKit({ client: net.client, adapter, scope: 'reply-after-query', auth: false })
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		let opened = 0
		try {
			void rows.preload().catch(() => {})
			await pump()
			net.open()
			opened = net.connections()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 0 }])
			const ready = observe(rows.utils.awaitSync())
			await until(() => ready.count === 1, 'initial awaitSync')
			const kitReply = rows.mutations.write({ n: 1 }),
				caller = observe(kitReply)
			await until(() => net.mutations().length === 1, 'kit request sent')
			const plain = observe(net.client.mutation(mutation, { n: 2 }))
			await until(() => net.mutations().length === 2, 'plain request sent')
			const ids = net.mutations().map((message) => message.requestId!)
			const commitTick = net.tick() + 1
			// Both commits happened at this timestamp; their original response frames are lost.
			net.disconnect()
			for (let tick = 0; tick < 20 && net.connections() === opened; tick++)
				await vi.advanceTimersByTimeAsync(500)
			expect(net.connections()).toBeGreaterThan(opened)
			await net.reconnect()
			opened = net.connections()
			await until(() => net.mutations().length === 2, 'same native requestIds replayed')
			expect(net.mutations().map((message) => message.requestId)).toEqual(ids)
			net.resolveMutation(ids[1], commitTick)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 2 }])
			await until(() => plain.count === 1, 'plain reply followed by query commits')
			net.resolveMutation(ids[0], commitTick)
			for (let tick = 0; tick < 20; tick++) await pump()
			await vi.advanceTimersByTimeAsync(2000)
			// SAFETY: inspection only; the real SDK owns these fields and settles its promises.
			const internals = net.client as unknown as { sync?: unknown; client?: unknown }
			// SAFETY: both installed SDKs expose the same base request manager through these fields.
			const sdkState = (internals.sync ?? internals.client) as {
				requestManager: { inflightRequests: Map<number, { status: { status: string } }> }
			}
			expect(sdkState.requestManager.inflightRequests.has(ids[0]!)).toBe(false)
			expect(
				{ ...caller },
				JSON.stringify({ plain, writeState: rows.utils.getWriteState() }),
			).toEqual({ count: 1, value: `server-result:${ids[0]}` })
		} finally {
			await kit.close().catch(() => {})
			const closing = net.client.close()
			if (net.connections() > opened) net.open()
			await closing
			expect(vi.getTimerCount()).toBe(0)
			vi.useRealTimers()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: a replayed plain mutation does not block kit handoff after query resync`, async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		const net = replayClient(sdk)
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'latency',
			auth: false,
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		try {
			void rows.preload().catch(() => {})
			await pump()
			net.open()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 0 }])
			await until(() => rows.utils.getWriteState().canDeliver, 'initial delivery ready')
			const plain = observe(net.client.mutation(mutation, { n: 1 }))
			const original = net.mutations()[0]!.requestId!
			const opened = net.connections()
			net.disconnect()
			const reply = rows.mutations.write({ n: 2 })
			void reply.catch(() => {})
			await reply.stored
			for (let tick = 0; tick < 20 && net.connections() === opened; tick++)
				await vi.advanceTimersByTimeAsync(500)
			await net.reconnect()
			expect(net.mutations().map((m) => m.requestId)).toEqual([original])
			for (let tick = 0; tick < 20; tick++) await pump()
			expect(net.mutations()).toHaveLength(1)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 1 }])
			await until(
				() => net.mutations().length === 2,
				'kit handoff must not wait for unrelated replay reply',
			)
			expect(plain.count).toBe(0)
			net.resolveMutation(original)
			net.resolveMutation(net.mutations()[1]!.requestId)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 2 }])
			await reply
		} finally {
			await kit.close().catch(() => {})
			await net.client.close()
			vi.useRealTimers()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	for (const mode of ['exact', 'legacy', 'oversize'] as const)
		test(`${sdk}: first socket restart already-applied ${mode} settles before a later transition or plain poke`, async () => {
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
			const net = replayClient(sdk),
				adapter = memoryAdapter()
			const kit = createKit({
				client: net.client,
				adapter,
				scope: 'accord-first-restart',
				auth: false,
				serverLedger: true,
			})
			const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
			let opened = 0
			try {
				void rows.preload().catch(() => {})
				await pump()
				net.open()
				opened = net.connections()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 0 }])
				await until(() => rows.utils.getState().status === 'live', 'first page query ready')
				const reply = rows.mutations.write({ n: 1 }),
					caller = observe(reply)
				await until(() => net.mutations().length === 1, 'original write handed to SDK')
				const id = net.mutations()[0]!.requestId!
				// Server applied the first send, but its success response was lost.
				net.disconnect()
				for (let tick = 0; tick < 20 && net.connections() === opened; tick++)
					await vi.advanceTimersByTimeAsync(500)
				await net.reconnect()
				opened = net.connections()
				expect(net.mutations().map((message) => message.requestId)).toEqual([id])
				expect(caller.count).toBe(0)
				expect(rows.utils.getWriteState().pendingCount).toBeGreaterThan(0)
				net.acknowledgeMutation(id, mode)
				await until(() => caller.count === 1, 'already-applied settles caller without Transition')
				if (mode === 'exact') expect(caller).toEqual({ count: 1, value: `server-result:${id}` })
				else expect(caller.error).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
				// SAFETY: both installed SDKs expose their base client for inspection only.
				const internals = net.client as unknown as { sync?: unknown; client?: unknown }
				// SAFETY: both base clients own the same real request manager shape.
				const base = (internals.sync ?? internals.client) as {
					requestManager: { inflightRequests: Map<number, unknown> }
				}
				expect(base.requestManager.inflightRequests.has(id)).toBe(false)
				await until(() => rows.utils.getWriteState().pendingCount === 0, 'logical caller retired')
				expect(await adapter.outbox!('accord-first-restart', (state) => state.entries)).toEqual([])
				for (let tick = 0; tick < 5; tick++)
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 1 }])
				const plain = observe(net.client.mutation(mutation, { n: 2 }))
				const plainId = net.mutations().at(-1)!.requestId!
				net.resolveMutation(plainId)
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', n: 2 }])
				await until(() => plain.count === 1, 'plain poke settles')
				expect(caller.count).toBe(1)
			} finally {
				await kit.close().catch(() => {})
				const closing = net.client.close()
				if (net.connections() > opened) net.open()
				await closing
				expect(vi.getTimerCount()).toBe(0)
				vi.useRealTimers()
			}
		})
