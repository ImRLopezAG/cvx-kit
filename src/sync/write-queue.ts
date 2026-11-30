import { outboxCharge, type OutboxSelection } from './outbox-records'
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Server and transport errors remain opaque at the queue boundary. */
import { type DefaultFunctionArgs } from 'convex/server'
import { jsonToConvex, type Value } from 'convex/values'
import { canonicalConvexBytes } from '../modules/contracts/idempotency'
import { type SyncPersistence } from './persistence'
import {
	type SyncQueuedWrite,
	type SyncFailedWrite,
	type SyncOutboxState,
	emptyOutbox,
} from './outbox-state'
import { type SyncManifest, isTrustedSyncManifest } from '../querying/shared/coverage'
import type { SyncMutationOptions } from './optimistic'
import { matchesWriteCheck } from '../querying/shared/write-checks'

export class SyncRetryableWriteError extends Error {}
export type SyncWriteState = Readonly<{
	online: boolean
	durable: boolean
	held: boolean
	pendingCount: number
	pending: readonly (SyncQueuedWrite & { status: 'saving' | 'queued' | 'sending' | 'confirming' })[]
	failed: readonly (SyncFailedWrite & { originalArgs: DefaultFunctionArgs })[]
	error?: unknown
}>
export type SyncWriteQueueOptions = {
	maxEntries?: number
	maxBytes?: number
	retryMs?: number
	onFailed?: (write: SyncFailedWrite & { originalArgs: DefaultFunctionArgs }) => void
}
type Reply = ReturnType<typeof deferred<Value>>
type WorkOwner = 'admission' | 'queue' | 'send' | 'confirmation' | 'peer' | 'recovery'
type Work = {
	sequence: number
	owner: WorkOwner
	entry: SyncQueuedWrite
	reply: Reply
	finished: Reply
	proposal: Promise<Value>
	refreshFailure: ReturnType<typeof deferred<never>>
	retryRefresh?: ReturnType<typeof deferred<void>>
	saved: boolean
	started(): boolean
}
type QueueConfiguration = {
	scope: string
	storage: SyncPersistence
	durable: boolean
	manifest: SyncManifest
	options: SyncWriteQueueOptions
	online(): boolean
	execute(name: string, args: DefaultFunctionArgs): Promise<Value>
	confirmed(entry: SyncQueuedWrite, result: Value): void
	activate(
		entry: SyncQueuedWrite,
		answer: () => Promise<Value>,
		options?: SyncMutationOptions,
		retryRefresh?: (error: unknown) => Promise<void>,
	): Promise<Value>
	ledger<T>(action: () => Promise<T>): Promise<T>
}

/** The queue owns transport ordering; the session editor owns presentation and refresh acceptance. */
export function writeQueue(config: QueueConfiguration) {
	const owner = crypto.randomUUID()
	const maxEntries = config.options.maxEntries ?? 1000,
		maxBytes = config.options.maxBytes ?? 4_000_000
	const retryMs = config.options.retryMs ?? 250
	for (const value of [maxEntries, maxBytes, retryMs])
		if (!Number.isSafeInteger(value) || value < 1)
			throw new Error('Write queue bounds must be positive safe integers')
	let heldNow = false
	const cachedEntries = new Map<string, SyncQueuedWrite>(),
		cachedFailed = new Map<string, SyncFailedWrite>()
	let state = emptyOutbox(),
		closed = false,
		failure: unknown
	let operations = Promise.resolve()
	let running: Promise<void> | undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	let attempt = 0
	let timerDue = 0
	// Every issued/reconstructed mutation is registered before activation and remains owned until terminal settlement.
	const work = new Map<string, Work>()
	let issued = 0
	let paused: unknown
	const completedIds = new Map<string, string>()
	let snapshot: SyncWriteState | undefined
	let snapshotKey: string | undefined
	let snapshotError: unknown
	const listeners = new Set<() => void>()
	function notify() {
		for (const listener of listeners) listener()
	}
	function transact<T>(
		change: (state: SyncOutboxState) => T,
		select?: OutboxSelection,
	): Promise<T> {
		let callbackError: unknown
		const next = config
			.ledger(() =>
				operations.then(async () => {
					if (!config.storage.outbox)
						throw new Error('This persistence driver does not support the offline outbox')
					try {
						const result = await config.storage.outbox(
							config.scope,
							(next) => {
								try {
									const beforeIds = [...next.entries, ...next.failed].map((entry) => entry.id)
									return { result: change(next), state: next, beforeIds }
								} catch (error) {
									callbackError = error
									throw error
								}
							},
							select,
						)
						if (!select) {
							cachedEntries.clear()
							cachedFailed.clear()
						}
						const pendingIds = new Set(result.state.entries.map((entry) => entry.id)),
							failedIds = new Set(result.state.failed.map((entry) => entry.id))
						for (const id of result.beforeIds) {
							if (!pendingIds.has(id)) cachedEntries.delete(id)
							if (!failedIds.has(id)) cachedFailed.delete(id)
						}
						for (const entry of result.state.entries) {
							cachedEntries.set(entry.id, entry)
							const item = work.get(entry.id)
							if (item) Object.assign(item.entry, entry)
						}
						for (const entry of result.state.failed) cachedFailed.set(entry.id, entry)
						state.held = result.state.held
						Object.defineProperty(state, 'entries', {
							configurable: true,
							get: () => [...cachedEntries.values()],
						})
						Object.defineProperty(state, 'failed', {
							configurable: true,
							get: () => [...cachedFailed.values()],
						})
						failure = undefined
						notify()
						return { ok: true as const, value: result.result }
					} catch (error) {
						// A rejected admission is not a failed durable operation: the atomic driver rolled it back.
						if (callbackError === error) return { ok: false as const, error }
						throw error
					}
				}),
			)
			.then((result) => {
				if (!result.ok) throw result.error
				return result.value
			})
		operations = next.then(
			() => {},
			() => {},
		)
		return next.catch((error) => {
			if (callbackError !== error) {
				failure = error
				notify()
			}
			throw error
		})
	}

	function schedule(delay?: number) {
		const wait = delay ?? Math.min(30_000, retryMs * 2 ** Math.min(attempt, 7))
		const due = Date.now() + wait
		if (closed || (timer && timerDue <= due)) return
		if (timer) clearTimeout(timer)
		if (delay === undefined) attempt++
		timerDue = due
		timer = setTimeout(() => {
			timer = undefined
			void drain().catch(() => {})
		}, wait)
		timer.unref?.()
	}
	function handoff(item: Work, owner: WorkOwner) {
		if (work.get(item.entry.id) !== item) throw new Error('Mutation ownership was already retired')
		item.owner = owner
	}
	// Only this function may settle a caller or remove it from the registry. Durable terminal
	// failures go through reject() first; storage failures retain a recovery owner and visible work.
	function settle(item: Work, outcome: { value: Value } | { error: unknown }) {
		if (work.get(item.entry.id) !== item) return
		item.retryRefresh?.reject(
			'error' in outcome ? outcome.error : new Error('Confirmation retired'),
		)
		if ('error' in outcome) {
			item.reply.reject(outcome.error)
			item.finished.reject(outcome.error)
		} else item.finished.resolve(outcome.value)
		work.delete(item.entry.id)
		notify()
	}
	function activate(entry: SyncQueuedWrite, options?: SyncMutationOptions) {
		const existing = work.get(entry.id)
		if (existing) return existing
		const reply = deferred<Value>(),
			finished = deferred<Value>()
		let started = false
		const item: Work = {
			entry,
			reply,
			finished,
			sequence: ++issued,
			owner: 'queue',
			proposal: Promise.resolve(null),
			refreshFailure: deferred<never>(),
			saved: true,
			started: () => started,
		}
		work.set(entry.id, item)
		const retryRefresh = (error: unknown): Promise<void> => {
			if (closed || work.get(entry.id) !== item)
				return Promise.reject(new Error('Sync session is closed'))
			if (config.online() && !(error instanceof SyncRetryableWriteError))
				return Promise.reject(error)
			handoff(item, 'recovery')
			item.retryRefresh = deferred<void>()
			item.refreshFailure.reject(error)
			schedule()
			notify()
			return item.retryRefresh.promise
		}
		item.proposal = (async () => {
			while (true) {
				try {
					return await config.activate(
						entry,
						() => {
							started = true
							return reply.promise
						},
						options,
						retryRefresh,
					)
				} catch (error) {
					// Non-presentation adapters may reject instead of retaining an active optimistic
					// journal. They still restart confirmation with the same saved reply/receipt.
					await retryRefresh(error)
				}
			}
		})()
		void item.proposal.catch(() => {})
		return item
	}
	function load() {
		return config.storage.outbox
			? transact((next) => next.entries).then((entries) => {
					if (closed) return
					for (const entry of entries) {
						const definition = config.manifest[entry.name]
						if (
							isTrustedSyncManifest(config.manifest) &&
							definition?.eligibility === 'write' &&
							definition.fingerprint === entry.fingerprint
						)
							activate(entry)
					}
				})
			: Promise.resolve()
	}
	let ready = load()
	void ready
		.then(
			() => drain(),
			() => {},
		)
		.catch(() => {})
	void ready.catch(() => {})
	async function reject(entry: SyncQueuedWrite, error: unknown) {
		const message = (error instanceof Error ? error.message : String(error)).slice(0, 512)
		const removed = await transact(
			(next) => {
				const doomed = next.entries.filter(
					(item) => item.id === entry.id || item.dependsOn === entry.id,
				)
				if (!doomed.some((item) => item.id === entry.id)) doomed.unshift(entry)
				next.entries = next.entries.filter((item) => !doomed.includes(item))
				const failed = doomed.map((item) => ({
					id: item.id,
					name: item.name,
					args: item.originalArgs ?? item.args,
					createdAt: item.createdAt,
					message: item.id === entry.id ? message : 'Dependent insert was rejected: ' + message,
				}))
				const failedIds = new Set(failed.map((item) => item.id))
				next.failed = next.failed.filter((item) => !failedIds.has(item.id))
				next.failed.push(...failed)
				return failed
			},
			{ ids: [entry.id], dependsOn: entry.id },
		)
		for (const failed of removed) {
			const item = work.get(failed.id)
			const cause = new Error(failed.message)
			if (item) settle(item, { error: cause })
			// Observer errors must not stop replay or change an already durable rejection.
			try {
				config.options.onFailed?.({ ...failed, originalArgs: decodeWriteArgs(failed.args) })
			} catch {
				/* host observer owns its exceptions */
			}
		}
	}
	const confirmation = (item: Work) => Promise.race([item.proposal, item.refreshFailure.promise])
	async function reconcileCompleted() {
		for (const item of [...work.values()]) {
			if (closed || heldNow || state.held) return
			if (!item.saved || cachedEntries.has(item.entry.id)) continue
			const failed = cachedFailed.get(item.entry.id)
			if (failed) {
				const error = new Error(failed.message)
				settle(item, { error })
				continue
			}
			// A peer removed an accepted entry after confirmation. Recover its result with the
			// same server-owned receipt, never a fresh key or an inferred successful outcome.
			const entry = item.entry
			handoff(item, 'peer')
			try {
				const result = await config.execute(entry.name, {
					...decodeWriteArgs(entry.args),
					_sync: {
						key: entry.id,
						issuedAt: entry.createdAt,
						clientKey: entry.clientKey,
						fingerprint: entry.fingerprint,
					},
				})
				if (closed) return
				config.confirmed(entry, result)
				if (entry.clientKey && typeof result === 'string') completedIds.set(entry.clientKey, result)
				if (entry.clientKey && typeof result === 'string')
					for (const dependent of work.values())
						if (dependent.entry.dependsOn === entry.id) {
							const definition = config.manifest[dependent.entry.name]
							if (definition?.eligibility === 'write')
								dependent.entry.args = encodeWriteValue({
									...decodeWriteArgs(dependent.entry.args),
									[definition.idArg]: result,
								})
						}
				item.reply.resolve(result)
				await confirmation(item)
				settle(item, { value: result })
			} catch (error) {
				if (closed || heldNow || state.held) return
				handoff(item, 'recovery')
				if (!config.online() || error instanceof SyncRetryableWriteError) throw error
				await reject(entry, error)
				continue
			}
		}
	}
	async function run() {
		await ready
		if (closed || !config.online() || heldNow || state.held) return
		for (const item of work.values()) {
			if (!item.retryRefresh) continue
			const retry = item.retryRefresh
			item.retryRefresh = undefined
			item.refreshFailure = deferred<never>()
			handoff(item, 'confirmation')
			retry.resolve()
		}
		paused = undefined
		const completed = new Map<string, { head: SyncQueuedWrite; item: Work; result: Value }>()
		for (const head of [...cachedEntries.values()]) {
			if (head.result === undefined) continue
			const definition = config.manifest[head.name]
			if (
				!isTrustedSyncManifest(config.manifest) ||
				definition?.eligibility !== 'write' ||
				definition.fingerprint !== head.fingerprint
			) {
				await reject(
					head,
					new Error('Queued mutation definition changed or is no longer replayable'),
				)
				continue
			}
			completed.set(head.id, { head, item: activate(head), result: decodeWriteValue(head.result) })
		}
		try {
			while (!closed && config.online() && !state.held && !heldNow) {
				const head = await transact(
					(next) => {
						const head = next.entries[0]
						if (next.held) return
						if (!head) return
						if (head.owner && head.owner !== owner && (head.leaseUntil ?? 0) > Date.now()) return
						head.owner = owner
						head.leaseUntil = Date.now() + 30_000
						return head
					},
					{ head: true },
				)
				if (closed || heldNow || state.held) return
				if (!head) {
					if (cachedEntries.size) await transact((next) => next.entries)
					await reconcileCompleted()
					if (cachedEntries.size) schedule(1000)
					return
				}
				const definition = config.manifest[head.name]
				if (
					!isTrustedSyncManifest(config.manifest) ||
					definition?.eligibility !== 'write' ||
					definition.fingerprint !== head.fingerprint
				) {
					await reject(
						head,
						new Error('Queued mutation definition changed or is no longer replayable'),
					)
					continue
				}
				const item = activate(head)
				handoff(item, 'send')
				try {
					let result: Value
					if (head.result !== undefined) result = decodeWriteValue(head.result)
					else {
						const args = decodeWriteArgs(head.args)
						result = await config.execute(head.name, {
							...args,
							_sync: {
								key: head.id,
								issuedAt: head.createdAt,
								clientKey: head.clientKey,
								fingerprint: head.fingerprint,
							},
						})
						if (closed) return
						await transact(
							(next) => {
								const current = next.entries.find((entry) => entry.id === head.id)
								if (current) current.result = encodeWriteValue(result)
								if (head.clientKey && typeof result === 'string')
									for (const dependent of next.entries)
										if (dependent.dependsOn === head.id) {
											const target = config.manifest[dependent.name]
											if (target?.eligibility !== 'write') continue
											dependent.originalArgs ??= dependent.args
											dependent.args = encodeWriteValue({
												...decodeWriteArgs(dependent.args),
												[target.idArg]: result,
											})
											delete dependent.dependsOn
										}
							},
							{ ids: [head.id], dependsOn: head.id },
						)
					}
					if (closed) return
					if (head.clientKey && typeof result === 'string') completedIds.set(head.clientKey, result)
					handoff(item, 'confirmation')
					completed.set(head.id, { head, item, result })
					attempt = 0
				} catch (error) {
					if (closed || heldNow || state.held) return
					// A storage or refresh failure after a successful send must retain its receipt and proposal for recovery.
					if (
						failure !== undefined ||
						!config.online() ||
						error instanceof SyncRetryableWriteError
					) {
						handoff(item, 'recovery')
						paused = error
						schedule()
						return
					}
					await reject(head, error)
				}
			}
		} finally {
			if (!closed && !heldNow && !state.held && completed.size) {
				for (const { head, result, item } of completed.values()) {
					config.confirmed(head, result)
					if (head.clientKey && typeof result === 'string') completedIds.set(head.clientKey, result)
					item.reply.resolve(result)
				}
				const values = [...completed.values()]
				const results = await Promise.allSettled(values.map(({ item }) => confirmation(item)))
				for (let index = 0; index < values.length; index++) {
					if (closed || heldNow || state.held) return
					const { head, item, result } = values[index],
						outcome = results[index]
					if (outcome.status === 'rejected') {
						if (
							failure !== undefined ||
							!config.online() ||
							outcome.reason instanceof SyncRetryableWriteError
						)
							throw outcome.reason
						await reject(head, outcome.reason)
						continue
					}
					await transact(
						(next) => {
							next.entries = next.entries.filter((entry) => entry.id !== head.id)
						},
						{ ids: [head.id] },
					)
					settle(item, { value: result })
				}
				notify()
			}
		}
	}
	function drain() {
		if (running) return running
		if (closed) return Promise.resolve()
		running = run().finally(() => {
			running = undefined
			if (cachedEntries.size && config.online() && !state.held && !heldNow) schedule()
		})
		void running.catch((error) => {
			failure = error
			notify()
			schedule()
		})
		return running
	}
	return {
		ready,
		ownership() {
			return [...work.values()].map((item) => ({
				id: item.entry.id,
				owner: item.owner,
				sequence: item.sequence,
			}))
		},
		enqueue(name: string, args: DefaultFunctionArgs, options: SyncMutationOptions = {}) {
			if (closed) return Promise.reject(new Error('Sync session is closed'))
			const definition = config.manifest[name]
			if (!isTrustedSyncManifest(config.manifest) || definition?.eligibility !== 'write')
				return Promise.reject(new Error('Opaque mutations cannot be queued'))
			for (const [field, validator] of Object.entries(definition.validators)) {
				const value = args[field]
				if (value === undefined && validator.optional) continue
				if (
					value === null &&
					validator.json.type === 'union' &&
					validator.json.value.some((member) => member.type === 'null')
				)
					continue
				for (const check of validator.checks ?? [])
					if (!matchesWriteCheck(check, value))
						return Promise.reject(
							new Error(`${name} field "${field}" failed ${check.op} validation`),
						)
			}
			const createdAt = Date.now(),
				id = `${createdAt}:${crypto.randomUUID()}`
			const entry: SyncQueuedWrite = {
				id,
				name,
				args: encodeWriteValue(args),
				createdAt,
				fingerprint: definition.fingerprint,
			}
			if (definition.operation === 'insert')
				entry.clientKey = options.clientKey ?? `sync:local:${crypto.randomUUID()}`
			const item = activate(entry, options)
			item.saved = false
			handoff(item, 'admission')
			void ready
				.then(async () => {
					if (!item.started()) await item.proposal
					return transact(
						(next) => {
							if (
								entry.clientKey &&
								(!/^sync:local:[A-Za-z0-9-]{1,128}$/.test(entry.clientKey) ||
									next.entries.some((item) => item.clientKey === entry.clientKey) ||
									completedIds.has(entry.clientKey))
							)
								throw new Error('Insert client key must be a unique sync:local: key')
							for (const [field, value] of Object.entries(args))
								if (
									containsLocalKey(value) &&
									(field !== definition.idArg ||
										typeof value !== 'string' ||
										definition.operation === 'insert')
								)
									throw new Error(
										'Unsupported queued dependency: only the declared id argument may reference a pending insert',
									)
							if (next.held)
								throw new Error(
									'Write queue is held after grant loss; resume or purge it explicitly',
								)
							const target = args[definition.idArg]
							if (typeof target === 'string' && target.startsWith('sync:local:')) {
								const parent = next.entries.find((parent) => parent.clientKey === target)

								const realId =
									parent?.result !== undefined
										? decodeWriteValue(parent.result)
										: completedIds.get(target)
								if (realId !== undefined) {
									if (typeof realId !== 'string') throw new Error('Invalid insert result')
									entry.originalArgs = entry.args
									entry.args = encodeWriteValue({ ...args, [definition.idArg]: realId })
								} else if (parent) entry.dependsOn = parent.id
								else
									throw new Error(
										'Unsupported queued dependency: expected a known insert client key',
									)
							}
							if (
								(next.count ?? next.entries.length + next.failed.length) >= maxEntries ||
								(next.bytes ?? 0) + outboxCharge(entry) > maxBytes
							)
								throw new Error('Write queue bounds exceeded')
							next.entries.push(entry)
						},
						{
							clientKeys: [
								entry.clientKey ?? '',
								typeof args[definition.idArg] === 'string' ? String(args[definition.idArg]) : '',
							],
						},
					)
				})
				.then(
					() => {
						item.saved = true
						if (work.has(id)) handoff(item, 'queue')
						notify()
						void drain().catch(() => {})
					},
					(error) => {
						settle(item, { error })
					},
				)
			notify()
			return item.finished.promise
		},
		changed() {
			if (timer) clearTimeout(timer)
			timer = undefined
			attempt = 0
			notify()
			void drain().catch(() => {})
		},
		async flush() {
			// Snapshot the call-time barrier, including append operations not yet durable.
			const barrier = issued
			await ready
			await operations
			if (failure !== undefined) await transact((next) => next.entries)
			do {
				if (closed) throw new Error('Sync session is closed')
				if (!config.online() || state.held || heldNow) break
				await drain()
				await operations
				if (failure !== undefined) throw failure
				if (paused !== undefined) throw paused
				if (![...work.values()].some((item) => item.sequence <= barrier)) break
				// A foreign durable lease is owned by the peer. Re-read it on the next turn;
				// do not steal it or report that the originating callers have completed.
				await new Promise<void>((resolve) => setTimeout(resolve, 25))
			} while (true)
			await operations
			if (failure !== undefined) throw failure
		},
		async retry() {
			ready = load()
			void ready.catch(() => {})
			await ready
			if (config.online() && !state.held && !heldNow) await drain()
		},
		hold() {
			heldNow = true
			state.held = true
			void transact((next) => {
				next.held = true
			}, {}).catch(() => {})
		},
		async resume() {
			if (closed) throw new Error('Sync session is closed')
			await transact((next) => {
				next.held = false
			}, {})
			heldNow = false
			void drain().catch(() => {})
		},
		async purge() {
			await transact((next) => {
				next.entries = []
				next.failed = []
				next.held = false
			})
			for (const item of [...work.values()])
				settle(item, { error: new Error('Write queue was purged') })
		},
		dismiss(id: string) {
			return transact(
				(next) => {
					next.failed = next.failed.filter((entry) => entry.id !== id)
				},
				{ ids: [id] },
			)
		},
		state(): SyncWriteState {
			const pending = [
				...state.entries.map((entry) => ({
					...entry,
					status:
						entry.result !== undefined
							? ('confirming' as const)
							: entry.owner === owner
								? ('sending' as const)
								: ('queued' as const),
				})),
				...[...work.values()]
					.filter((item) => !cachedEntries.has(item.entry.id))
					.map((item) => ({
						...item.entry,
						status: item.saved ? ('confirming' as const) : ('saving' as const),
					})),
			]
			const key = JSON.stringify({
				online: config.online(),
				held: state.held || heldNow,
				pending,
				failed: state.failed,
			})
			if (snapshot && key === snapshotKey && failure === snapshotError) return snapshot
			snapshotKey = key
			snapshotError = failure
			snapshot = structuredClone({
				online: config.online(),
				durable: config.durable,
				held: state.held || heldNow,
				pendingCount: pending.length,
				pending,
				failed: state.failed.map((entry) => ({
					...entry,
					originalArgs: decodeWriteArgs(entry.args),
				})),
				error: failure,
			})
			return snapshot
		},
		subscribe(listener: () => void) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		close() {
			closed = true
			if (timer) clearTimeout(timer)
			listeners.clear()
			for (const item of work.values()) {
				const error = new Error('Sync session is closed; saved writes remain queued')
				settle(item, { error })
			}
		},
	}
}
export function encodeWriteValue(value: unknown): string {
	return canonicalConvexBytes(value, {
		maxDepth: 16,
		maxNodes: 10000,
		maxBytes: 1_000_000,
		maxArrayLength: 4096,
		maxObjectFields: 256,
	})
}
export function decodeWriteValue(bytes: string): Value {
	return jsonToConvex(JSON.parse(bytes))
}
export function decodeWriteArgs(bytes: string): DefaultFunctionArgs {
	const value = decodeWriteValue(bytes)
	if (!value || Array.isArray(value) || value instanceof ArrayBuffer || Object(value) !== value)
		throw new Error('Corrupt queued mutation arguments')
	// SAFETY: queued arguments are native Convex objects, validated before enqueue and by server registration on replay.
	return value as DefaultFunctionArgs
}

function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}

function containsLocalKey(value: unknown): boolean {
	if (typeof value === 'string') return value.startsWith('sync:local:')
	if (!value || typeof value !== 'object' || value instanceof ArrayBuffer) return false
	return Object.values(value).some(containsLocalKey)
}
