/* oxlint-disable anti-slop/no-unknown-parameters -- Native Convex payloads and transport rejections cross this boundary. */
/* Delivery state machine (persisted states: queued/sent; all other states are session-local).
 * State           Event -> next              Guard / actor
 * saving          admission -> queued        current admission generation/revision; atomic adapter transaction
 * queued          claim -> claimed queued   active run, unheld, unexpired foreign lease absent; runner transaction
 * claimed queued  preparation -> sent       same claim, run/revision; persist sender/proof and remember no handoff yet
 * prepared sent   native handoff -> sent     handoff() alone; synchronous generation/revision/online/owner/sender check
 * prepared sent   offline/hold -> prepared   local no-handoff knowledge survives; resume under a new valid claim
 * sent (own call) native result -> known     record local outcome immediately, independently of drain/claim ownership
 * known result    ack/reject -> removed      same durable sender/claim + active run; atomic remove (rejection adds failed)
 * known result    storage failure -> known  retain settled native call; retry persistence, never resend
 * sent (own call) offline rejection -> uncertain retain rejected call; explicit retry may replace only this rejected call
 * sent            lease expiry -> peer claim transfer claim, preserve original sender/proof; original SDK call may remain pending
 * sent (ledger)   claim -> sent/handoff     replay same envelope in FIFO order; server high-water mark deduplicates
 * sent (fallback) fresh landed -> removed   even live owner; revalidate sender/claim; recovery runner
 * sent (fallback) fresh absent -> queued    owner proven dead BEFORE query starts; revalidate sender/claim (best effort, see docs)
 * sent (fallback) unknown/live absent -> uncertain host retry/discard or later fresh recheck; positive evidence may still retire
 * uncertain       explicit retry -> queued  new revision; rejected calls only are retired; host owns replay decision
 * removed         reconcile -> settled      every authoritative read/commit; own known outcome or explicit retirement error
 * settled success hold -> presentation waits caller already settled; resume presentation only outside refusal/close/purge fence
 * settled success refresh -> complete       optimistic presentation finishes independently from caller settlement
 * any pending     discard -> discarded      synchronous revision/cancellation; durable removal; explicit retirement error
 * any local       close -> retired          fence handoffs, settle local callers; durable queued/sent records survive
 * any pending     purge -> purged           fence handoffs, settle local callers; transaction deletes durable records
 *
 * In ledger mode every unresolved scope predecessor blocks later sequences. Explicit
 * discard leaves a permanent sequence gap (the server accepts gaps); it cannot cancel
 * a native call already sent. Fallback blocks only intersecting targets. Interrupting
 * a wait never cancels the SDK call: nativePending retains lifetime ownership until
 * that call really settles. No host callback or await occurs between the final gate
 * check and native registration/handoff. Async recovery never publishes on old claims.
 */
import { makeFunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import { outboxCharge, type OutboxSelection } from './outbox-records'
import type { SyncPersistence } from './persistence'
import type { SyncQueuedWrite, SyncFailedWrite, SyncOutboxState } from './outbox-state'

export type DeliveryWrite = SyncQueuedWrite & {
	collectionId: string
	targets: string[]
	delivery: 'queued' | 'sent'
	/** Session that performed the native handoff, preserved when a peer claims delivery work. */
	sentBy?: string
	sentProof?: string
	engine?: { clientId: string; seq: number }
}
export type UncertainWrite = Readonly<{
	id: string
	name: string
	args: DefaultFunctionArgs
	collectionId: string
}>
export type KitWriteState = Readonly<{
	online: boolean
	held: boolean
	pendingCount: number
	pending: readonly (UncertainWrite & {
		status: 'saving' | 'queued' | 'sent' | 'confirming' | 'uncertain'
	})[]
	predictionErrors: readonly { id: string; message: string }[]
	failed: readonly SyncFailedWrite[]
	error?: unknown
}>
export type DeliveryDefinition = {
	targets: Set<string>
	activate(
		args: DefaultFunctionArgs,
		localId: string,
		answer: () => Promise<Value>,
		retry: (error: unknown) => Promise<void>,
		predictionError: (error: unknown) => void,
	): Promise<Value>
	landed(entry: DeliveryWrite): Promise<boolean | undefined>
	confirmed(entry: DeliveryWrite, result: Value): void
}
type NativeCall = { promise: Promise<Value>; status: 'pending' | 'fulfilled' | 'rejected' }
type NativeOutcome = { result: Value } | { error: unknown }
type RegistryItem = {
	admitted: boolean
	outcome?: NativeOutcome
	terminal?: NativeOutcome
	confirmed?: boolean
	presenting?: boolean
	entry: DeliveryWrite
	reply: ReturnType<typeof deferred<Value>>
	answer: ReturnType<typeof deferred<Value>>
	presentation: Promise<Value>
	owner: 'saving' | 'queue' | 'send' | 'confirmation'
	sequence: number
}
export function deliveryQueue(config: {
	storage: SyncPersistence
	serverLedger?: boolean
	scope: string
	online(): boolean
	execute(
		ref: ReturnType<typeof makeFunctionReference<'mutation'>>,
		args: DefaultFunctionArgs,
	): Promise<Value>
	ledger<T>(action: () => Promise<T>): Promise<T>
	onUncertain?(
		write: UncertainWrite,
	): void | 'retry' | 'discard' | Promise<void | 'retry' | 'discard'>
	maxEntries?: number
	maxBytes?: number
	retryMs?: number
}) {
	const definitions = new Map<string, DeliveryDefinition>(),
		items = new Map<string, RegistryItem>()
	const predictionErrors = new Map<string, string>()
	const uncertain = new Set<string>(),
		listeners = new Set<() => void>()
	const wakeups = new Set<() => void>()
	const renewals = new Set<() => void>()
	const interruptions = new Set<() => void>()
	const presentations = new Set<() => void>()
	const prepared = new Map<string, number>()
	const cancelled = Symbol('delivery interrupted')
	function interrupt() {
		for (const wake of interruptions) wake()
	}
	async function wait<T>(
		promise: Promise<T>,
		id: string,
		current: ReturnType<typeof token>,
	): Promise<T> {
		// Host callbacks can invalidate the run synchronously before returning a rejected promise.
		// Observe that promise even when cancellation means we must not await its result.
		void promise.catch(() => {})
		if (!active(id, current)) throw cancelled
		let wake!: () => void
		const stopped = new Promise<never>((_resolve, reject) => {
			wake = () => {
				if (!active(id, current)) reject(cancelled)
			}
			interruptions.add(wake)
		})
		try {
			return await Promise.race([promise, stopped])
		} finally {
			interruptions.delete(wake)
		}
	}
	let cached: SyncOutboxState = { entries: [], failed: [], held: false },
		saving = Promise.resolve(),
		running: Promise<void> | undefined,
		closed = false,
		purging = false,
		generation = 0,
		admissionGeneration = 0,
		requested = false,
		held = false,
		error: unknown,
		sequence = 0
	let timer: ReturnType<typeof setTimeout> | undefined,
		attempt = 0,
		snapshot: KitWriteState | undefined,
		snapshotKey = '',
		snapshotError: unknown
	const revisions = new Map<string, number>()
	const token = (id: string) => ({ generation, revision: revisions.get(id) ?? 0 })
	const active = (id: string, value: ReturnType<typeof token>) =>
		!closed &&
		!purging &&
		!held &&
		value.generation === generation &&
		value.revision === (revisions.get(id) ?? 0)
	function invalidate() {
		generation++
		interrupt()
		for (const stop of renewals) stop()
		running = undefined
		requested = false
		if (timer) clearTimeout(timer)
		timer = undefined
	}
	function beginPurge() {
		if (purging) return
		purging = true
		admissionGeneration++
		invalidate()
		for (const item of items.values()) finish(item, { error: new Error('Writes purged') })
	}
	const calls = new Map<string, NativeCall>()
	const nativePending = new Set<Promise<Value>>()
	const owner = crypto.randomUUID()
	let sessionReady:
		| Promise<Awaited<ReturnType<NonNullable<SyncPersistence['openSession']>>> | undefined>
		| undefined
	function openSession() {
		if (!sessionReady) {
			const pending = Promise.resolve().then(() =>
				config.storage.openSession?.(config.scope, owner),
			)
			sessionReady = pending
			void pending.catch(() => {
				if (sessionReady === pending) sessionReady = undefined
			})
		}
		return sessionReady
	}
	function renew(entry: DeliveryWrite, current: ReturnType<typeof token>) {
		let stopped = false,
			handle: ReturnType<typeof setTimeout>
		const stop = () => {
			stopped = true
			clearTimeout(handle)
			renewals.delete(stop)
		}
		function arm() {
			handle = setTimeout(() => {
				if (!active(entry.id, current)) {
					stop()
					return
				}
				void transact(
					(state) => {
						const row = state.entries.find((e) => e.id === entry.id)
						if (!active(entry.id, current) || !row || row.owner !== owner) return false
						row.leaseUntil = Date.now() + 30000
						return true
					},
					{ ids: [entry.id] },
				)
					.then(
						(owned) => {
							if (!owned) stop()
						},
						() => stop(),
					)
					.finally(() => {
						if (!stopped && active(entry.id, current)) arm()
					})
			}, 10000)
			handle.unref?.()
		}
		renewals.add(stop)
		arm()
		return stop
	}
	function notify() {
		for (const listener of listeners) listener()
		for (const wake of wakeups) wake()
		wakeups.clear()
	}
	function transact<T>(
		change: (state: SyncOutboxState) => T,
		select?: OutboxSelection,
	): Promise<T> {
		const next = config.ledger(() =>
			saving.then(async () => {
				if (!config.storage.outbox)
					throw new Error('The adapter must support atomic outbox records')
				const answer = await config.storage.outbox(
					config.scope,
					(state) => ({ value: change(state), state }),
					select,
				)
				if (!select) cached = answer.state
				else {
					const touched = new Set([
						...(select.ids ?? []),
						...answer.state.entries.map((e) => e.id),
						...answer.state.failed.map((e) => e.id),
					])
					cached.entries = [
						...cached.entries.filter((e) => !touched.has(e.id)),
						...answer.state.entries,
					]
					cached.failed = [
						...cached.failed.filter((e) => !touched.has(e.id)),
						...answer.state.failed,
					]
					cached.held = answer.state.held
				}
				error = undefined
				reconcile(
					select
						? new Set([
								...(select.ids ?? []),
								...answer.state.entries.map((e) => e.id),
								...answer.state.failed.map((e) => e.id),
							])
						: undefined,
				)
				notify()
				return answer.value
			}),
		)
		saving = next.then(
			() => {},
			(cause) => {
				error = cause
				notify()
			},
		)
		return next
	}
	function schedule() {
		if (timer || closed) return
		timer = setTimeout(
			() => {
				timer = undefined
				void drain().catch(() => {})
			},
			Math.min(30000, (config.retryMs ?? 250) * 2 ** Math.min(attempt++, 7)),
		)
		timer.unref?.()
	}
	function finish(item: RegistryItem, outcome: { result: Value } | { error: unknown }) {
		if (items.get(item.entry.id) !== item) return
		items.delete(item.entry.id)
		prepared.delete(item.entry.id)
		calls.delete(item.entry.id)
		if ('error' in outcome) {
			item.answer.reject(outcome.error)
			item.reply.reject(outcome.error)
		} else item.reply.resolve(outcome.result)
		notify()
	}
	// Settlement follows durable terminal evidence and the local native outcome, never
	// the drain generation or lease owner. Presentation has its own refusal/run fence.
	function reconcile(touched?: Set<string>) {
		for (const item of items.values()) {
			if (!item.terminal && (!touched || touched.has(item.entry.id))) {
				if (cached.entries.some((row) => row.id === item.entry.id)) item.admitted = true
				else if (item.admitted) {
					const failure = cached.failed.find((row) => row.id === item.entry.id)
					item.terminal = item.outcome ?? {
						error: new Error(
							failure?.message ??
								'Write retired without a local native result (peer acknowledgement, discard or purge)',
						),
					}
					uncertain.delete(item.entry.id)
					if ('result' in item.terminal) item.reply.resolve(item.terminal.result)
					else item.reply.reject(item.terminal.error)
				}
			}
			if (!item.terminal || item.presenting) continue
			if ('error' in item.terminal) {
				finish(item, item.terminal)
				continue
			}
			item.owner = 'confirmation'
			if (closed || purging || held || cached.held) continue
			if (!item.confirmed) {
				item.confirmed = true
				definitions.get(item.entry.fingerprint)?.confirmed(item.entry, item.terminal.result)
			}
			if (items.get(item.entry.id) !== item || closed || purging || held || cached.held) continue
			item.presenting = true
			item.answer.resolve(item.terminal.result)
			void item.presentation.then(
				() => finish(item, item.terminal!),
				(cause) => finish(item, { error: cause }),
			)
		}
	}

	function activate(entry: DeliveryWrite) {
		const previous = items.get(entry.id)
		if (previous) return previous
		const definition = definitions.get(entry.fingerprint)
		if (!definition) return
		const item: RegistryItem = {
			admitted: cached.entries.some((row) => row.id === entry.id),
			entry,
			reply: deferred<Value>(),
			answer: deferred<Value>(),
			presentation: Promise.resolve(null),
			owner: 'queue',
			sequence: ++sequence,
		}
		items.set(entry.id, item)
		item.presentation = definition.activate(
			decodeArgs(entry.args),
			entry.clientKey!,
			() => item.answer.promise,
			async () => {
				await new Promise<void>((resolve, reject) => {
					if (closed) {
						reject(new Error('Collection is closed'))
						return
					}
					const stop = () => {
						clearTimeout(handle)
						presentations.delete(stop)
						reject(new Error('Collection is closed'))
					}
					const handle = setTimeout(() => {
						presentations.delete(stop)
						resolve()
					}, config.retryMs ?? 250)
					presentations.add(stop)
					handle.unref?.()
				})
				if (closed) throw new Error('Collection is closed')
			},
			(cause) => {
				predictionErrors.set(entry.id, cause instanceof Error ? cause.message : String(cause))
				// Bound diagnostics independently from successfully retired writes.
				if (predictionErrors.size > (config.maxEntries ?? 1000))
					predictionErrors.delete(predictionErrors.keys().next().value!)
				notify()
			},
		)
		void item.presentation.catch(() => {})
		return item
	}
	let loaded = false
	function load() {
		return transact((state) => {
			if (config.serverLedger && !state.engine)
				state.engine = { clientId: crypto.randomUUID(), next: 1 }
			return state.entries
		}).then(() => {
			loaded = true
		})
	}
	let ready = load()
	void ready.catch(() => {})
	function publicWrite(entry: DeliveryWrite): UncertainWrite {
		return {
			id: entry.id,
			name: entry.name,
			args: decodeArgs(entry.args),
			collectionId: entry.collectionId,
		}
	}
	async function reject(entry: DeliveryWrite, cause: unknown, current: ReturnType<typeof token>) {
		const applied = await transact(
			(state) => {
				if (
					!active(entry.id, current) ||
					!owns(
						state.entries.find((e) => e.id === entry.id),
						entry,
					)
				)
					return false
				state.entries = state.entries.filter((e) => e.id !== entry.id)
				state.failed.push({
					id: entry.id,
					name: entry.name,
					args: entry.originalArgs ?? entry.args,
					createdAt: entry.createdAt,
					message: String(cause instanceof Error ? cause.message : cause),
				})
				return true
			},
			{ ids: [entry.id] },
		)
		if (!active(entry.id, current) || !applied) return
		uncertain.delete(entry.id)
		const item = items.get(entry.id)
		if (item) finish(item, { error: cause })
	}
	async function decide(id: string, retry: boolean) {
		const native = calls.get(id)
		if (retry && native && native.status !== 'rejected') {
			// A live call or a successful call awaiting durable acknowledgement must never be reissued.
			void drain().catch(() => {})
			return
		}
		if (retry && native?.status === 'rejected') {
			calls.delete(id)
			const item = items.get(id)
			if (item) item.outcome = undefined
		}
		revisions.set(id, (revisions.get(id) ?? 0) + 1)
		prepared.delete(id)
		interrupt()
		const current = token(id)
		// A refusal pauses sends, not the host's explicit decisions. Newer decisions still supersede older ones.
		const decisionActive = () =>
			!closed && !purging && current.revision === (revisions.get(id) ?? 0)
		if (!retry) {
			const item = items.get(id)
			if (item)
				finish(item, {
					error: new Error('Write discarded; a native call already sent cannot be undone'),
				})
		}
		const decision = await transact(
			(state) => {
				if (!decisionActive()) return
				const entry = state.entries.find((e) => e.id === id)
				if (!entry) return state.failed.some((e) => e.id === id) ? 'failed' : 'missing'
				if (retry && isDelivery(entry)) {
					entry.delivery = 'queued'
					delete entry.owner
					delete entry.leaseUntil
				} else state.entries = state.entries.filter((e) => e.id !== id)
				return 'applied'
			},
			{ ids: [id] },
		)
		if (!decisionActive()) return
		if (retry && decision === 'failed')
			throw new Error(
				'A terminal failure is settled; invoke the named mutation again to create a new write',
			)
		if (retry && decision === 'missing') throw new Error('Write is no longer pending')
		uncertain.delete(id)
		const item = items.get(id)
		if (!retry && item) {
			item.answer.resolve(null)
			finish(item, { result: null })
		}
		notify()
		void drain().catch(() => {})
	}
	// This is the only native mutation handoff. Prepare all host-controlled inputs before
	// the final synchronous check; register lifetime ownership before invoking the SDK.
	function handoff(entry: DeliveryWrite, current: ReturnType<typeof token>) {
		const existing = calls.get(entry.id)
		const ref = makeFunctionReference<'mutation'>(entry.name)
		const args = entry.engine
			? { ...decodeArgs(entry.args), _sync: entry.engine }
			: decodeArgs(entry.args)
		const online = config.online()
		const row = cached.entries.find((e) => e.id === entry.id)
		if (
			!online ||
			!active(entry.id, current) ||
			cached.held ||
			!row ||
			!isDelivery(row) ||
			row.delivery !== 'sent' ||
			row.owner !== owner ||
			row.sentBy !== owner ||
			row.sentProof !== entry.sentProof
		)
			return
		if (existing) return existing
		const result = deferred<Value>()
		const call: NativeCall = { promise: result.promise, status: 'pending' }
		calls.set(entry.id, call)
		nativePending.add(call.promise)
		prepared.delete(entry.id)
		const item = items.get(entry.id)
		const outcome = (value: NativeOutcome) => {
			call.status = 'result' in value ? 'fulfilled' : 'rejected'
			nativePending.delete(call.promise)
			if (item && items.get(entry.id) === item && calls.get(entry.id) === call) {
				item.outcome = value
				reconcile(new Set([entry.id]))
			}
		}
		void call.promise.then(
			(result) => outcome({ result }),
			(error) => outcome({ error }),
		)
		try {
			result.resolve(config.execute(ref, args))
		} catch (cause) {
			result.reject(cause)
		}
		return call
	}
	function owns(row: SyncQueuedWrite | undefined, entry: DeliveryWrite) {
		return (
			row &&
			isDelivery(row) &&
			row.owner === owner &&
			row.delivery === 'sent' &&
			row.sentBy === entry.sentBy &&
			row.sentProof === entry.sentProof
		)
	}

	function updateOwned(
		entry: DeliveryWrite,
		current: ReturnType<typeof token>,
		update: (state: SyncOutboxState, row: DeliveryWrite) => void,
	) {
		return transact(
			(state) => {
				const row = state.entries.find((e) => e.id === entry.id)
				if (!active(entry.id, current) || !owns(row, entry) || !row || !isDelivery(row))
					return false
				update(state, row)
				return true
			},
			{ ids: [entry.id] },
		)
	}

	async function run() {
		const epoch = generation
		const currentRun = () => !closed && !purging && !held && epoch === generation
		await ready
		if (!currentRun()) return
		const liveness = await openSession()
		if (!currentRun()) return
		await saving
		if (!currentRun() || !config.online()) return
		await transact((state) => state.entries)
		if (!currentRun()) return
		const blocked = new Set<string>()
		for (const raw of cached.entries.slice()) {
			if (!isDelivery(raw)) continue
			const current = token(raw.id)
			let entry = raw
			const definition = definitions.get(entry.fingerprint)
			if (!definition || entry.targets.some((target) => blocked.has(target))) {
				if (config.serverLedger || entry.engine) {
					schedule()
					break
				}
				for (const target of entry.targets) blocked.add(target)
				continue
			}
			if (!currentRun() || !active(entry.id, current) || cached.held || !config.online()) return
			const claim = await transact(
				(state) => {
					const candidate = state.entries.find((e) => e.id === entry.id)
					if (!active(entry.id, current) || !candidate || !isDelivery(candidate) || state.held)
						return false
					if (
						candidate.owner &&
						candidate.owner !== owner &&
						(candidate.leaseUntil ?? 0) > Date.now()
					)
						return false
					if (candidate.delivery === 'sent') candidate.sentBy ??= candidate.owner
					candidate.owner = owner
					candidate.leaseUntil = Date.now() + 30000
					return structuredClone(candidate)
				},
				{ ids: [entry.id] },
			)
			if (!currentRun() || !active(entry.id, current)) return
			if (!claim || cached.held) {
				if (!closed && !held && !cached.held) schedule()
				if (config.serverLedger || entry.engine) break
				for (const target of entry.targets) blocked.add(target)
				continue
			}
			entry = claim
			const stopRenewing = renew(entry, current)
			try {
				if (
					!entry.engine &&
					entry.delivery === 'sent' &&
					!calls.has(entry.id) &&
					!(entry.sentBy === owner && prepared.get(entry.id) === current.revision)
				) {
					let landed: boolean | undefined
					try {
						// A negative observation is usable only when its query starts AFTER death.
						const alive =
							entry.sentBy && liveness && entry.sentProof === liveness.proof
								? await wait(liveness.isAlive(entry.sentBy), entry.id, current)
								: undefined
						if (!active(entry.id, current)) return
						landed = await wait(definition.landed(entry), entry.id, current)
						if (!active(entry.id, current)) return
						if (landed === false && alive !== false) landed = undefined
						const owned = await transact(
							(state) =>
								active(entry.id, current) &&
								!!owns(
									state.entries.find((e) => e.id === entry.id),
									entry,
								),
							{ ids: [entry.id] },
						)
						if (!active(entry.id, current) || !owned) return
					} catch (cause) {
						if (!active(entry.id, current)) return
						error = cause
						schedule()
						throw cause
					}
					if (!active(entry.id, current) || cached.held) return
					if (landed === undefined) {
						for (const target of entry.targets) blocked.add(target)
						if (!uncertain.has(entry.id)) {
							uncertain.add(entry.id)
							notify()
							const decision = await wait(
								Promise.resolve(config.onUncertain?.(publicWrite(entry))),
								entry.id,
								current,
							)
							if (!active(entry.id, current)) return
							if (decision === 'retry' || decision === 'discard')
								await decide(entry.id, decision === 'retry')
							if (decision === 'retry') schedule()
						}
						if (config.serverLedger || entry.engine) break
						continue
					}
					if (landed) {
						uncertain.delete(entry.id)
						const removed = await updateOwned(entry, current, (state) => {
							state.entries = state.entries.filter((e) => e.id !== entry.id)
						})
						if (!active(entry.id, current) || !removed) return

						continue
					}
					uncertain.delete(entry.id)
					const requeued = await updateOwned(entry, current, (_state, row) => {
						row.delivery = 'queued'
					})
					if (!active(entry.id, current) || !requeued) return
				}
				if (uncertain.has(entry.id)) {
					if (config.serverLedger || entry.engine) break
					for (const target of entry.targets) blocked.add(target)
					continue
				}
				const item = activate(entry)
				if (!item) continue
				// Persist intent before handing the native call to Convex. A crash in this gap is conservatively ambiguous.
				const sent = await transact(
					(state) => {
						const row = state.entries.find((e) => e.id === entry.id)
						if (
							!active(entry.id, current) ||
							state.held ||
							!row ||
							!isDelivery(row) ||
							row.owner !== owner
						)
							return false
						row.delivery = 'sent'
						if (!calls.has(entry.id)) {
							row.sentBy = owner
							row.sentProof = liveness?.proof
							prepared.set(entry.id, current.revision)
						}
						return structuredClone(row)
					},
					{ ids: [entry.id] },
				)
				if (sent) entry = sent
				if (!sent || !active(entry.id, current) || cached.held || !config.online()) return
				item.owner = 'send'
				notify()
				try {
					// A peer may have changed the durable sender. Reuse our known SDK outcome;
				// only a new native call needs the sender check at the handoff gate.
				const call = calls.get(entry.id) ?? handoff(entry, current)
					if (!call) return
					await wait(call.promise, entry.id, current)
				} catch (cause) {
					if (!active(entry.id, current)) return
					if (!config.online()) {
						error = cause
						uncertain.add(entry.id)
						notify()
						throw cause
					}
					await reject(entry, cause, current)
					continue
				}
				if (!active(entry.id, current)) return
				// Retry storage independently from the already settled native call. Never resend on ack failure.
				const acknowledged = await updateOwned(entry, current, (state) => {
					state.entries = state.entries.filter((e) => e.id !== entry.id)
				})
				if (!active(entry.id, current) || !acknowledged) return

				attempt = 0
			} finally {
				stopRenewing()
			}
		}
	}
	function drain() {
		if (running) {
			requested = true
			return running
		}
		if (closed || purging) return Promise.resolve()
		requested = false
		const runGeneration = generation
		const task = run()
			.catch((cause) => {
				if (cause === cancelled || runGeneration !== generation) return
				error = cause
				schedule()
				throw cause
			})
			.finally(() => {
				if (running !== task) return
				running = undefined
				notify()
				if (requested && !closed && !held && config.online()) void drain().catch(() => {})
			})
		running = task
		void running.catch(() => {})
		return running
	}
	return {
		register(key: string, definition: DeliveryDefinition) {
			definitions.set(key, definition)
			void ready.then(() => drain()).catch(() => {})
		},
		enqueue(key: string, name: string, args: DefaultFunctionArgs) {
			if (closed || purging) return Promise.reject(new Error('Collection is closed or purging'))
			const definition = definitions.get(key)
			if (!definition) return Promise.reject(new Error('Mutation is not registered'))
			const id = crypto.randomUUID()
			const entry: DeliveryWrite = {
				id,
				name,
				args: encode(args),
				fingerprint: key,
				collectionId: key.split('\n')[0],
				targets: [...definition.targets],
				delivery: 'queued',
				createdAt: Date.now(),
				clientKey: 'sync:local:' + id,
			}
			const current = token(id),
				admittedIn = admissionGeneration
			const item = activate(entry)!
			item.owner = 'saving'
			// Prediction may declare explicit cross-collection targets synchronously during activation.
			entry.targets = [...definition.targets]
			void ready
				.then(() =>
					transact(
						(state) => {
							if (
								purging ||
								admittedIn !== admissionGeneration ||
								current.revision !== (revisions.get(id) ?? 0)
							)
								return
							if (config.serverLedger) {
								if (!state.engine || !Number.isSafeInteger(state.engine.next))
									throw new Error('Server ledger sequence exhausted')
								entry.engine = { clientId: state.engine.clientId, seq: state.engine.next++ }
							}
							if (state.held || held) throw new Error('Writes are held after refusal')
							if (
								(state.count ?? state.entries.length) >= (config.maxEntries ?? 1000) ||
								(state.bytes ?? 0) + outboxCharge(entry) > (config.maxBytes ?? 4000000)
							)
								throw new Error('Write queue bounds exceeded')
							state.entries.push(entry)
							return true
						},
						{ ids: [id] },
					),
				)
				.then(
					(admitted) => {
						if (!admitted) {
							finish(item, { error: new Error('Write admission cancelled') })
							return
						}
						item.owner = 'queue'
						if (!active(id, current)) return
						void drain().catch(() => {})
					},
					(cause) => finish(item, { error: cause }),
				)
			notify()
			return item.reply.promise
		},
		async flush() {
			await ready
			await saving
			if (!config.online()) return
			await drain()
			while (running && config.online() && !held && !cached.held) await running
			await saving
			if (config.online() && !held && !cached.held)
				await Promise.all(
					[...items.values()]
						.filter((item) => item.owner === 'confirmation')
						.map((item) => item.presentation),
				)
			if (error !== undefined) throw error
		},
		changed() {
			if (timer) clearTimeout(timer)
			timer = undefined
			notify()
			void drain().catch(() => {})
		},
		async retry() {
			if (!loaded) ready = load()
			await ready
			await transact((state) => state.entries)
			await drain()
		},
		hold() {
			held = true
			admissionGeneration++
			invalidate()
			void transact((state) => {
				state.held = true
			}, {}).catch(() => {})
			notify()
		},
		async resume() {
			held = false
			await transact((state) => {
				state.held = false
			}, {})
			await drain()
		},
		retryWrite: (id: string) => decide(id, true),
		discardWrite: (id: string) => decide(id, false),
		beginPurge,
		async purge() {
			beginPurge()
			await transact((state) => {
				state.entries = []
				state.failed = []
				state.held = false
			})
			held = false
			purging = false
			uncertain.clear()
			predictionErrors.clear()
			for (const item of items.values()) finish(item, { error: new Error('Writes purged') })
			notify()
		},
		async close() {
			closed = true
			for (const stop of presentations) stop()
			invalidate()
			if (timer) clearTimeout(timer)
			const inFlight = [...nativePending]
			for (const item of items.values()) finish(item, { error: new Error('Collection is closed') })
			await saving
			const lifetime = sessionReady
			if (inFlight.length) {
				// Closing a viewport/session does not cancel the SDK call. Retain proof until it settles or the platform dies.
				void Promise.allSettled(inFlight)
					.then(async () => (await lifetime)?.close())
					.catch(() => {})
			} else await (await lifetime)?.close()
		},
		state(): KitWriteState {
			const rows = new Map<string, KitWriteState['pending'][number]>(
				cached.entries.filter(isDelivery).map((entry) => [
					entry.id,
					{
						...publicWrite(entry),
						status: uncertain.has(entry.id) ? ('uncertain' as const) : entry.delivery,
					},
				]),
			)
			for (const item of items.values())
				if (!rows.has(item.entry.id))
					rows.set(item.entry.id, {
						...publicWrite(item.entry),
						status: item.owner === 'saving' ? 'saving' : 'confirming',
					})
			const value = {
				online: config.online(),
				held: held || cached.held,
				pendingCount: rows.size,
				pending: [...rows.values()],
				predictionErrors: [...predictionErrors].map(([id, message]) => ({ id, message })),
				failed: cached.failed,
				error,
			}
			const key = JSON.stringify({ ...value, error: undefined })
			if (snapshot && snapshotKey === key && snapshotError === error) return snapshot
			snapshot = value
			snapshotKey = key
			snapshotError = error
			return snapshot
		},
		subscribe(listener: () => void) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}
export function decodeArgs(value: string): DefaultFunctionArgs {
	// SAFETY: only Convex mutation args are encoded into outbox argument fields.
	return jsonToConvex(JSON.parse(value)) as DefaultFunctionArgs
}
function isDelivery(entry: SyncQueuedWrite): entry is DeliveryWrite {
	return 'delivery' in entry && 'collectionId' in entry && 'targets' in entry
}
function encode(value: unknown) {
	// SAFETY: the enqueue boundary accepts only Convex mutation arguments.
	return JSON.stringify(convexToJson(value as Value))
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
