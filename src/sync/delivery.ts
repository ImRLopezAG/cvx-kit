import type { StorageErasureResult } from './persistence'
import { SyncError } from './errors'
import { normalizeError } from '../normalize-error'
import { checkAdmission, type AdmissionRequest } from './admission'
import { ScopeRetiredError } from './opened-scopes'
import { validInvalidation } from './channel'
import { PersistenceUnavailableError } from './unavailable'
/* oxlint-disable anti-slop/no-unknown-parameters -- Native Convex payloads and transport rejections cross this boundary. */
/* Delivery state machine (persisted states: queued/sent; all other states are session-local).
 * State           Event -> next              Guard / actor
 * saving          admission -> queued        current admission generation/revision; atomic adapter transaction
 * queued          claim -> claimed queued   active run, unheld; initial-load recovery or no unexpired foreign lease; runner transaction
 * claimed queued  preparation -> sent       same claim, run/revision; persist sender and remember no handoff yet
 * prepared sent   native handoff -> sent     handoff() alone; synchronous generation/revision/online/owner/sender check
 * prepared sent   offline/hold -> prepared   local no-handoff knowledge survives; resume under a new valid claim
 * sent (own call) native result -> known     record local outcome immediately, independently of drain/claim ownership
 * known result    ack/reject -> removed      success proves logical write; rejection requires originating sender/attempt + current claim
 * known result    storage failure -> known  retain settled native call; retry persistence, never resend
 * sent (own call) offline rejection -> uncertain fallback holds; ledger retries rejected transport attempt with same envelope
 * sent            lease expiry -> peer claim transfer claim, preserve original sender/attempt; original SDK call may remain pending
 * sent (ledger)   claim -> sent/handoff     replay same envelope in FIFO order; server high-water mark deduplicates
 * sent (fallback) fresh landed -> removed   even live owner; revalidate sender/claim; recovery runner
 * sent (fallback) absent/unknown -> uncertain no local native call; host retry/discard alone authorizes replay
 * uncertain       fresh landed -> removed   positive fresh evidence; revalidate sender/claim before retiring
 * uncertain       local success -> known    registered fulfilled call supersedes uncertainty; wake even without native wait
 * uncertain       explicit retry -> queued  new revision; rejected calls only are retired; host owns replay decision
 * removed         reconcile -> settled      every authoritative read/commit; own success, matching terminal rejection, or explicit retirement error; interrupt continuation
 * sent            sender/attempt changes -> rebind interrupt obsolete local wait; pending caller follows logical write
 * older success   newer attempt pending -> known interrupt newer wait; acknowledge logical success without waiting for transport
 * stale rejection newer attempt pending -> pending never retires another attempt or releases FIFO predecessor
 * settled success hold -> presentation waits caller already settled; resume presentation only outside refusal/close/purge fence
 * settled success refresh -> complete       optimistic presentation finishes independently from caller settlement
 * any pending     discard -> discarded      synchronous revision/cancellation; durable removal; explicit retirement error
 * any local       close -> detached         fence handoffs/presentation; logical callers and native outcomes survive
 * unsent          purge -> purged           fence handoffs; typed cancellation after durable removal succeeds
 * sent            purge -> detached         remove recovery/presentation; retain known native outcomes
 *
 * In ledger mode every unresolved scope predecessor blocks later sequences. Explicit
 * discard leaves a permanent sequence gap (the server accepts gaps); it cannot cancel
 * a native call already sent. Fallback blocks only intersecting targets. Interrupting
 * a wait never cancels the SDK call; a late server commit remains possible.
 * No host callback or await occurs between the final gate
 * check and native registration/handoff. Async recovery never publishes on old claims.
 *
 * Runner gate / wake source (uncertainty is also a native-outcome consumer):
 * closed/purging: close ends presentation, not logical results; purge fences work pending durable removal.
 * offline: connection changed()/explicit flush or retry. Local known-success acknowledgement bypasses sends.
 * local held: resume(); registered native success still wakes durable acknowledgement, not presentation.
 * durable peer held: bounded retry timer rereads metadata while a pending row or an unpresented local
 *   item waits on it; an empty held queue does not poll. Peer resume need not notify this session.
 * foreign lease: initial-load records claim immediately; ordinary live contention uses a 5s lease renewed every 1.5s.
 *   The bounded retry timer rereads claims; neither takeover nor expiry authorizes fallback resend by itself.
 * missing definition: register() or bounded peer-terminal polling; preserves FIFO/target dependencies.
 * blocked target: predecessor completion/discard/retry interrupts and restarts; its unresolved gate owns the wake.
 * uncertain: bounded fresh-evidence/peer-terminal polling, host retry/discard, or registered native success.
 * pending native: native resolve/reject, lease renewal/rebind, or retirement interruption.
 * presentation held: resume()/peer-hold polling; caller settlement remains independent.
 */
import { acknowledgedWithoutResult } from './answer'
import { makeFunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import { outboxCharge, type OutboxSelection } from './outbox-records'
import type { SyncPersistence } from './persistence'
import type { WriteTrace } from './write-trace'
import type {
	SyncQueuedWrite,
	SyncFailedWrite,
	SyncOutboxState,
	SyncWriteOutcome,
} from './outbox-state'
import { isSyncEngineAcknowledgement } from './protocol'

import {
	rejectedDeliveryReply,
	writeError,
	WritesPurgedError,
	WriteOutcomeUnknownError,
} from './receipt'
// oxlint-disable-next-line cvx/no-internal-reexports -- Existing engine consumers share the public receipt constructors across the lazy boundary.
export { rejectedDeliveryReply, WritesPurgedError, WriteOutcomeUnknownError } from './receipt'
// oxlint-disable-next-line cvx/no-internal-reexports -- Keep the engine's existing receipt type import path source-compatible.
export type { DeliveryReply } from './receipt'

export type DeliveryWrite = SyncQueuedWrite & {
	collectionId: string
	targets: string[]
	delivery: 'queued' | 'sent'
	/** Session that performed the native handoff, preserved when a peer claims delivery work. */
	sentBy?: string
	/** Unique native attempt; legacy records without it remain recoverable. */
	sentAttempt?: string
	engine?: { clientId: string; seq: number }
}
export type UncertainWrite = Readonly<{
	id: string
	name: string
	args: DefaultFunctionArgs
	collectionId: string
}>
export type KitWriteState = Readonly<{
	/** Platform and WebSocket connectivity, independent of authentication or native overlays. */
	online: boolean
	/** Transport, confirmed authority, activation, storage and holds permit native handoff. */
	canDeliver: boolean
	/** Current delivery gate; pending native mutations do not pause handoff authority. */
	pauseReason: 'none' | 'offline' | 'confirming' | 'preparing' | 'held' | 'storage' | 'scope'
	/** Writes are currently refused because durable storage is unavailable. */
	storageUnavailable: boolean
	held: boolean
	/** Durable or current-session hold reason; legacy holds require explicit resume. */
	holdCause?: SyncOutboxState['holdCause']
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
	optimistic?: boolean
	activate(
		args: DefaultFunctionArgs,
		localId: string,
		answer: () => Promise<Value | typeof acknowledgedWithoutResult>,
		retry: (error: unknown) => Promise<void>,
		predictionError: (error: unknown) => void,
		targets: readonly string[],
		pending: () => boolean,
		request?: AdmissionRequest,
	):
		| Promise<Value | typeof acknowledgedWithoutResult>
		| { presentation: Promise<Value | typeof acknowledgedWithoutResult>; prepared: Promise<void> }
	landed(entry: DeliveryWrite): Promise<boolean | undefined>
	confirmed(entry: DeliveryWrite, result: Value): void
}
type NativeAttempt = { sender: string; attempt: string }
type NativeCall = NativeAttempt & {
	outcome?: NativeOutcome
	resultUnavailable?: boolean
	promise: Promise<Value>
	status: 'pending' | 'fulfilled' | 'rejected'
	ambiguous?: boolean
}
type NativeOutcome = { result: Value; resultUnavailable?: boolean } | { error: unknown }
type LogicalReceipt = {
	issuedBy?: string
	admission?: AdmissionRequest
	reply: ReturnType<typeof deferred<Value>>
	outcome?: NativeOutcome & NativeAttempt
	/** A closed session persisted this exact intent but fenced handoff first. */
	prepared?: NativeAttempt
}
type LogicalScope = {
	receipts: Map<string, LogicalReceipt>
	calls: Map<string, NativeCall[]>
	listeners: Set<() => void>
}
// Session replacement cancels optimistic presentation, not the admitted command.
// The host identity includes both the raw client and raw adapter; scopes never mix.
const logicalOwners = new WeakMap<object, Map<string, LogicalScope>>()
type SettledWrite = (SyncQueuedWrite | SyncFailedWrite) & { settled: SyncWriteOutcome }
type TerminalObserver = (
	removed: ReadonlySet<string>,
	failures: readonly SyncFailedWrite[],
	settled?: readonly SettledWrite[],
) => void
const terminalObservers = new WeakMap<object, Map<string, Set<TerminalObserver>>>()
type RegistryItem = {
	queueRetired?: boolean
	purged?: boolean
	purgeMayHaveSent?: boolean
	admitted: boolean
	removed?: { failure?: SyncFailedWrite }
	outcome?: NativeOutcome & NativeAttempt
	terminal?: NativeOutcome
	confirmed?: boolean
	presenting?: boolean
	entry: DeliveryWrite
	reply: ReturnType<typeof deferred<Value>>
	answer: ReturnType<typeof deferred<Value | typeof acknowledgedWithoutResult>>
	presentation: Promise<Value | typeof acknowledgedWithoutResult>
	prepared: Promise<void>
	owner: 'saving' | 'queue' | 'send' | 'confirmation'
	sequence: number
}
export function deliveryQueue(config: {
	storage: SyncPersistence
	trace?: WriteTrace
	traceClient?: object
	traceStorageDeferred?: boolean
	callerOwner?: object
	/** Retain native outcomes for receipts issued by public kit sessions. */
	retainOutcomes?: boolean
	/** Terminal native ownership outlives read-session detachment. */
	observeClose?(listener: () => void): () => void
	serverLedger?: boolean
	scope: string
	scopeEpoch?: Promise<number>
	admissionError?(): Error | undefined
	pauseReason?(): KitWriteState['pauseReason']
	/** Exact native handoff authority gate; never replace this with transport connectivity. */
	online(): boolean
	/** Connectivity for display only; omitted by standalone queues whose online gate is transport-only. */
	transportOnline?(): boolean
	transportConnecting?(): boolean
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
	/** Retain rejected arguments for at most seven days by default. Zero disables retention. */
	failedMaxAgeMs?: number
	/** Retain at most 100 terminal failures by default, keeping the newest rejections. */
	failedMaxEntries?: number
	retryMs?: number
	onRejected?(error: unknown): void
	canPrepare?(targets: readonly string[]): boolean
}) {
	// oxlint-disable-next-line anti-slop/no-object-parameters -- WeakMap keys carry identity only; no fields are consumed.
	function logicalScope(key: object) {
		let scopes = logicalOwners.get(key)
		if (!scopes) logicalOwners.set(key, (scopes = new Map()))
		let logical = scopes.get(config.scope)
		if (!logical)
			scopes.set(
				config.scope,
				(logical = {
					receipts: new Map(),
					calls: new Map(),
					listeners: new Set(),
				}),
			)
		return logical
	}
	// oxlint-disable-next-line anti-slop/no-object-parameters -- WeakMap keys carry identity only; no fields are consumed.
	function terminalScope(key: object) {
		let scopes = terminalObservers.get(key)
		if (!scopes) terminalObservers.set(key, (scopes = new Map()))
		let observers = scopes.get(config.scope)
		if (!observers) scopes.set(config.scope, (observers = new Set()))
		return observers
	}
	function releaseEmptyScopes() {
		const logical = logicalOwners.get(callerOwner)?.get(config.scope)
		if (logical && !logical.receipts.size && !logical.calls.size && !logical.listeners.size)
			logicalOwners.get(callerOwner)?.delete(config.scope)
		for (const key of new Set([config.storage, storageIdentity, callerOwner])) {
			const scopes = terminalObservers.get(key)
			if (scopes?.get(config.scope)?.size === 0) scopes.delete(config.scope)
		}
	}
	let storageIdentity: SyncPersistence = config.storage
	let callerOwner = config.callerOwner ?? {}
	let { receipts, calls, listeners: outcomeListeners } = logicalScope(callerOwner)
	let terminalSets = [...new Set([config.storage, storageIdentity, callerOwner])].map(terminalScope)
	const failedMaxAgeMs = config.failedMaxAgeMs ?? 7 * 86400000
	const failedMaxEntries = config.failedMaxEntries ?? 100
	if (!Number.isFinite(failedMaxAgeMs) || failedMaxAgeMs < 0)
		throw normalizeError(
			new RangeError('failedMaxAgeMs must be finite and nonnegative'),
			'SYNC_FAILED',
		)
	if (!Number.isSafeInteger(failedMaxEntries) || failedMaxEntries < 0)
		throw normalizeError(
			new RangeError('failedMaxEntries must be a nonnegative safe integer'),
			'SYNC_FAILED',
		)
	let failedTimer: ReturnType<typeof setTimeout> | undefined
	function retainedFailures(failed: readonly SyncFailedWrite[]) {
		if (failedMaxAgeMs === 0 || failedMaxEntries === 0) return []
		const now = Date.now()
		const newest = failed
			.map((row, index) => ({ row, index }))
			.filter(
				({ row }) =>
					row.settled?.diagnostic !== false &&
					now - (row.failedAt ?? row.createdAt) < failedMaxAgeMs,
			)
			.sort(
				(a, b) =>
					(b.row.failedAt ?? b.row.createdAt) - (a.row.failedAt ?? a.row.createdAt) ||
					b.index - a.index,
			)
			.slice(0, failedMaxEntries)
		const keep = new Set(newest.map(({ row }) => row.id))
		return failed.filter((row) => keep.has(row.id))
	}
	function pruneFailed(state: SyncOutboxState) {
		const keep = new Set(retainedFailures(state.failed).map((row) => row.id))
		state.failed = state.failed.filter((row) => {
			const before = outboxCharge(row)
			row.message = diagnosticMessage(row.message)
			if (row.settled && Date.now() - row.settled.at >= settledMaxAgeMs) {
				delete row.settled
				delete row.issuedBy
			}
			if (!keep.has(row.id) && row.settled) {
				row.args = ''
				row.name = ''
				row.message = ''
				row.settled.diagnostic = false
			}
			const retained = keep.has(row.id) || row.settled !== undefined
			if (state.count !== undefined && !retained) state.count--
			if (state.bytes !== undefined) state.bytes += (retained ? outboxCharge(row) : 0) - before
			return retained
		})
	}
	function armFailedExpiry(retry = false) {
		if (failedTimer) clearTimeout(failedTimer)
		failedTimer = undefined
		const expiring = [...cached.failed, ...cached.entries.filter((row) => row.settled)]
		if (closed || !expiring.length) return
		const expiresAt = expiring.reduce(
			(soonest, row) =>
				Math.min(
					soonest,
					row.settled ? row.settled.at + settledMaxAgeMs : Infinity,
					'message' in row && row.settled?.diagnostic !== false
						? (row.failedAt ?? row.createdAt) + failedMaxAgeMs
						: Infinity,
				),
			Infinity,
		)
		failedTimer = setTimeout(
			() => {
				failedTimer = undefined
				void transact(() => {}, {
					failed: true,
					ids: cached.entries.filter((row) => row.settled).map((row) => row.id),
				}).catch(() => armFailedExpiry(true))
			},
			Math.min(
				2147483647,
				retry ? Math.max(1000, config.retryMs ?? 250) : Math.max(1, expiresAt - Date.now()),
			),
		)
		failedTimer.unref?.()
	}
	// Results are normally picked up within one read (250 ms). Five minutes bounds
	// abandoned terminal payloads; suspended issuers can no longer expect the reply.
	const settledMaxAgeMs = 5 * 60000
	const pickups = new Map<string, string>()
	function storeOutcome(state: SyncOutboxState, row: SyncQueuedWrite, outcome: NativeOutcome) {
		if (!row.issuedBy) {
			state.entries = state.entries.filter((entry) => entry.id !== row.id)
			return
		}
		if (row.settled && (!row.settled.unknown || ('result' in outcome && outcome.resultUnavailable)))
			return
		row.settled = encodeOutcome(outcome)
		delete row.owner
		delete row.leaseUntil
	}
	function encodeOutcome(outcome: NativeOutcome): SyncWriteOutcome {
		const encoded = encodeNativeOutcome(outcome)
		return outcomeBytes(encoded) > 64 * 1024 ? { at: encoded.at, unknown: true } : encoded
	}
	function encodeNativeOutcome(outcome: NativeOutcome): SyncWriteOutcome {
		if ('result' in outcome)
			return outcome.resultUnavailable
				? { at: Date.now(), unknown: true }
				: { at: Date.now(), result: encode(outcome.result) }
		const cause = writeError(outcome.error)
		const data = 'data' in cause ? cause.data : undefined
		const error: NonNullable<SyncWriteOutcome['error']> = {
			code: cause.code,
			message: cause.message,
		}
		if (data !== undefined) error.data = encode(data)
		return { at: Date.now(), error }
	}
	function diagnosticMessage(message: string) {
		if (outcomeBytes(message) <= 4096) return message
		const prefix = message.slice(0, 1024),
			last = prefix.charCodeAt(prefix.length - 1)
		return (last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix) + '…'
	}
	function diagnosticOutcome(failure: SyncFailedWrite | undefined, id: string) {
		// Diagnostics are not a native reply. Issued callers require the full outcome.
		return failure && !receipts.get(id)?.issuedBy
			? writeError(failure.message)
			: unavailableResult()
	}
	function outcomeBytes(value: unknown) {
		return new TextEncoder().encode(JSON.stringify(value)).byteLength
	}
	function pruneOutcomes(state: SyncOutboxState) {
		const rows = [...state.entries, ...state.failed].filter((row) => row.settled)
		// Normalize already-stored replies too; an oversized payload must not survive a reload.
		for (const row of rows) {
			if (outcomeBytes(row.settled) <= 64 * 1024) continue
			const before = outboxCharge(row)
			row.settled = { at: row.settled!.at, unknown: true, diagnostic: row.settled!.diagnostic }
			if (state.bytes !== undefined) state.bytes += outboxCharge(row) - before
		}
		let bytes = rows.reduce((sum, row) => sum + outcomeBytes(row), 0),
			count = rows.length
		const evicted = new Set<string>()
		for (const row of rows.sort((a, b) => a.settled!.at - b.settled!.at)) {
			if (count <= 100 && bytes <= 1024 * 1024) break
			bytes -= outcomeBytes(row)
			count--
			const before = outboxCharge(row)
			if ('fingerprint' in row || row.settled!.diagnostic === false) {
				evicted.add(row.id)
				if (state.count !== undefined) state.count--
				if (state.bytes !== undefined) state.bytes -= before
			} else {
				delete row.settled
				delete row.issuedBy
				if (state.bytes !== undefined) state.bytes += outboxCharge(row) - before
			}
		}
		state.entries = state.entries.filter((row) => !evicted.has(row.id))
		state.failed = state.failed.filter((row) => !evicted.has(row.id))
	}
	function admissionBudget(state: SyncOutboxState) {
		const outcomes = [...state.entries, ...state.failed].filter((row) => row.settled)
		return {
			count: (state.count ?? state.entries.length + state.failed.length) - outcomes.length,
			bytes: (state.bytes ?? 0) - outcomes.reduce((sum, row) => sum + outboxCharge(row), 0),
		}
	}
	function decodeOutcome(outcome: SyncWriteOutcome): NativeOutcome {
		if (outcome.error) {
			const error = Object.assign(new Error(outcome.error.message), { code: outcome.error.code })
			if (outcome.error.data !== undefined)
				Object.assign(error, { data: jsonToConvex(JSON.parse(outcome.error.data)) })
			return { error }
		}
		if (outcome.result !== undefined) return { result: jsonToConvex(JSON.parse(outcome.result)) }
		return { error: unavailableResult() }
	}
	let pickupTimer: ReturnType<typeof setTimeout> | undefined
	function watchPickup() {
		if (pickupTimer || ![...items.values()].some((item) => receipts.get(item.entry.id)?.issuedBy))
			return
		pickupTimer = setTimeout(() => {
			pickupTimer = undefined
			const ids = [...items.values()]
				.filter((item) => receipts.get(item.entry.id)?.issuedBy)
				.map((item) => item.entry.id)
			if (!ids.length) return
			void transact(() => {}, { ids })
				.catch(() => {})
				.finally(watchPickup)
		}, 250)
		pickupTimer.unref?.()
	}
	function observeSettled(settled: readonly SettledWrite[]) {
		const ids: string[] = []
		for (const row of settled) {
			const item = items.get(row.id)
			if (!item || item.purged) continue
			const receipt = receipts.get(row.id)
			if (receipt?.issuedBy && receipt.issuedBy !== row.issuedBy) continue
			const own = item.outcome
			if (
				row.settled.unknown &&
				own &&
				(('result' in own && !own.resultUnavailable) ||
					('error' in own &&
						'sentBy' in row &&
						row.sentBy === own.sender &&
						row.sentAttempt === own.attempt))
			) {
				retire(item, own)
				continue
			}
			if (
				row.settled.unknown &&
				// Fallback landed evidence retires delivery, but the external sender
				// can still replace this marker with its actual native outcome.
				((receipt?.issuedBy && !('engine' in row && row.engine)) ||
					calls.get(row.id)?.some((call) => call.status === 'pending'))
			) {
				item.queueRetired = true
				continue
			}
			if (receipt?.issuedBy) {
				pickups.set(row.id, receipt.issuedBy)
				ids.push(row.id)
			}
			retire(
				item,
				own &&
					'error' in own &&
					row.settled.error &&
					'sentBy' in row &&
					row.sentBy === own.sender &&
					row.sentAttempt === own.attempt
					? own
					: row.settled.unknown
						? { result: null, resultUnavailable: true }
						: decodeOutcome(row.settled),
			)
		}
		if (ids.length) void transact(() => {}, { ids }).catch(() => {})
	}
	const definitions = new Map<string, DeliveryDefinition>(),
		items = new Map<string, RegistryItem>()
	const predictionErrors = new Map<string, string>()
	const discarding = new Set<string>()
	const uncertain = new Map<string, Pick<DeliveryWrite, 'sentBy' | 'sentAttempt'>>(),
		listeners = new Set<() => void>()
	const wakeups = new Set<() => void>()
	const renewals = new Set<() => void>()
	const interruptions = new Set<() => void>()
	const presentations = new Set<() => void>()
	const repairs = new Map<string, Set<() => void>>()
	function stopRepairs(id?: string) {
		for (const [key, stops] of repairs)
			if (id === undefined || key === id) for (const stop of stops) stop()
	}
	const prepared = new Map<string, number>()
	// Only records observed while opening/recovering this session bypass an old
	// claim. Sent fallback records still cannot hand off without positive evidence
	// or an explicit host decision; ledger envelopes are safe to resend.
	const recoveryClaims = new Set<string>()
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
		retirement: Error | undefined,
		purging = false,
		generation = 0,
		admissionGeneration = 0,
		requested = false,
		held = false,
		holdCause: SyncOutboxState['holdCause'],
		error: unknown,
		outcomeObserverError: Error | undefined,
		sequence = 0
	let timer: ReturnType<typeof setTimeout> | undefined,
		timerAt = 0,
		attempt = 0,
		snapshot: KitWriteState | undefined,
		snapshotKey = '',
		snapshotError: unknown
	let unnativeClose: (() => void) | undefined
	const admissions = new Set<Promise<void>>()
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
		stopRepairs()
		admissionGeneration++
		invalidate()
	}
	const waitingCalls = new Map<string, { call: NativeCall; revision: number }>()
	function sameAttempt(row: DeliveryWrite, call: NativeAttempt) {
		return row.sentBy === call.sender && row.sentAttempt === call.attempt
	}
	function knownCall(entry: DeliveryWrite) {
		const local = calls.get(entry.id) ?? []
		return (
			local.find((call) => call.status === 'fulfilled') ??
			local.find((call) => sameAttempt(entry, call))
		)
	}
	function hasSuccessfulWork() {
		return [...items.values()].some(
			(item) =>
				!item.terminal && calls.get(item.entry.id)?.some((call) => call.status === 'fulfilled'),
		)
	}
	function rejectUnavailableResult(item: RegistryItem, call: NativeCall) {
		if (
			call.resultUnavailable &&
			!item.terminal &&
			!calls.get(item.entry.id)?.some((other) => other.status === 'pending')
		)
			receipts.get(item.entry.id)?.reply.reject(unavailableResult())
	}
	// Acknowledgement consumes proof of logical success, not permission to send.
	// Hold/connectivity/lease/definition gates cannot mask that proof; presentation
	// remains separately fenced by reconcile(). Discard/purge/close still retire it.
	function acknowledgeSuccess(item: RegistryItem, call: NativeCall) {
		const entry = item.entry,
			revision = revisions.get(entry.id) ?? 0
		return transact(
			(state) => {
				const row = state.entries.find((row) => row.id === entry.id)
				if (
					purging ||
					items.get(entry.id) !== item ||
					item.terminal ||
					revision !== (revisions.get(entry.id) ?? 0) ||
					!calls.get(entry.id)?.includes(call) ||
					call.status !== 'fulfilled' ||
					!row ||
					row.fingerprint !== entry.fingerprint
				)
					return false
				storeOutcome(state, row, call.outcome!)
				return true
			},
			{ ids: [entry.id] },
		).then((acknowledged) => {
			// The transaction picks up exact peer outcomes before committing an
			// unknown marker. Only then can a sole ACK exhaust this caller's result.
			rejectUnavailableResult(item, call)
			return acknowledged
		})
	}
	async function acknowledgeKnownSuccesses() {
		for (const item of items.values()) {
			if (closed || purging) return
			const success = calls.get(item.entry.id)?.find((call) => call.status === 'fulfilled')
			if (!item.terminal && success) await acknowledgeSuccess(item, success)
		}
	}

	function interruptWrite(id: string) {
		// Close already invalidated every delivery generation. Preserve admission's
		// revision so a write accepted before close can finish saving for next session.
		if (!closed) revisions.set(id, (revisions.get(id) ?? 0) + 1)
		prepared.delete(id)
		requested = true
		interrupt()
		queueMicrotask(() => {
			if (!closed && !purging && (!held || hasSuccessfulWork())) void drain().catch(() => {})
		})
	}
	function retire(item: RegistryItem, outcome: NativeOutcome) {
		if (item.terminal) return
		item.terminal = outcome
		interruptWrite(item.entry.id)
		uncertain.delete(item.entry.id)
		if ('result' in outcome) {
			if (outcome.resultUnavailable) item.reply.reject(unavailableResult())
			else item.reply.resolve(outcome.result)
		} else item.reply.reject(outcome.error)
	}
	const owner = crypto.randomUUID()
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
						row.leaseUntil = Date.now() + 5000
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
			}, 1500)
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
		committed?: (value: T) => void,
	): Promise<T> {
		// Include the bounded failed partition in point transactions so rejection and
		// admission prune atomically, including failures written by another session.
		if (select) select = { ...select, failed: true, outcomes: true }
		const next = config.ledger(() =>
			saving.then(async () => {
				if (!config.storage.outbox)
					throw new SyncError('The adapter must support atomic outbox records')
				const answer = await config.storage.outbox(
					config.scope,
					(state) => {
						const previous = state.entries.map((row) => row.id)
						const noticeKey = () =>
							JSON.stringify(
								[...state.entries, ...state.failed].map((row) => [row.id, row.settled]),
							)
						const beforeNotice = noticeKey()
						// Storage may have been recreated since load. Allocate a new identity
						// atomically; existing writes keep their original ledger envelopes.
						if (config.serverLedger && !state.engine)
							state.engine = { clientId: crypto.randomUUID(), next: 1 }
						const collected = new Map<string, SettledWrite>()
						// Ledger ACKs exhaust the retained result. Fallback landed markers
						// remain writable until the external native sender supplies its reply.
						const picked = (row: SyncQueuedWrite | SyncFailedWrite) =>
							row.settled &&
							(!row.settled.unknown || ('engine' in row && row.engine)) &&
							row.issuedBy &&
							(pickups.get(row.id) === row.issuedBy ||
								receipts.get(row.id)?.issuedBy === row.issuedBy)
						function collectOwn() {
							for (const row of [...state.entries, ...state.failed])
								if (picked(row) && row.settled)
									collected.set(row.id, structuredClone({ ...row, settled: row.settled }))
							state.entries = state.entries.filter((row) => {
								if (!picked(row)) return true
								if (state.count !== undefined) state.count--
								if (state.bytes !== undefined) state.bytes -= outboxCharge(row)
								return false
							})
							state.failed = state.failed.filter((row) => {
								if (!picked(row)) return true
								const retained = row.settled?.diagnostic !== false
								const before = outboxCharge(row)
								delete row.settled
								delete row.issuedBy
								if (state.count !== undefined && !retained) state.count--
								if (state.bytes !== undefined)
									state.bytes += (retained ? outboxCharge(row) : 0) - before
								return retained
							})
						}
						// Pickup is part of this transaction, before TTL/count/byte eviction.
						// Promise settlement still waits for the committed detached evidence below.
						collectOwn()
						pruneFailed(state)
						pruneOutcomes(state)
						const value = change(state)
						pruneOutcomes(state)
						const failures = state.failed
						for (const row of [...state.entries, ...state.failed])
							if (row.settled)
								collected.set(row.id, structuredClone({ ...row, settled: row.settled }))
						const settled = [...collected.values()]
						collectOwn()
						state.entries = state.entries.filter(
							(row) => !row.settled || Date.now() - row.settled.at < settledMaxAgeMs,
						)
						pruneFailed(state)
						const remaining = new Set(state.entries.map((row) => row.id))
						const removed = previous.filter((id) => !remaining.has(id))
						return {
							value,
							state,
							failures,
							removed,
							settled,
							changed: beforeNotice !== noticeKey(),
						}
					},
					select,
				)
				if (!select) cached = answer.state
				else {
					const touched = new Set([
						...(select.ids ?? []),
						...cached.failed.map((e) => e.id),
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
					cached.holdCause = answer.state.holdCause
				}
				error = undefined
				committed?.(answer.value)
				observeSettled(answer.settled)
				for (const id of answer.removed) pickups.delete(id)
				reconcile(
					select
						? new Set([
								...(select.ids ?? []),
								...answer.state.entries.map((e) => e.id),
								...answer.state.failed.map((e) => e.id),
							])
						: undefined,
					answer.failures,
				)
				armFailedExpiry()
				// Only a removal witnessed inside this atomic change can settle another
				// session. A delayed read may predate that session's admission entirely.
				const removed = new Set(answer.removed)
				if (removed.size || answer.settled.length)
					for (const key of new Set([config.storage, storageIdentity, callerOwner]))
						for (const observer of terminalObservers.get(key)?.get(config.scope) ?? [])
							observer(removed, answer.failures, answer.settled)
				if (answer.changed && config.retainOutcomes)
					config.storage.channel?.publish({
						scope: config.scope,
						origin: owner,
						kind: 'queue',
						identity: null,
					})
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
	function schedule(maxDelay = 30000) {
		if (closed) return
		const delay = Math.min(maxDelay, (config.retryMs ?? 250) * 2 ** Math.min(attempt, 7))
		const due = Date.now() + delay
		if (timer && timerAt <= due) return
		if (timer) clearTimeout(timer)
		timerAt = due
		attempt++
		timer = setTimeout(() => {
			timer = undefined
			// Durable success repair must not wait behind an unrelated SDK call.
			void acknowledgeKnownSuccesses()
				.then(() => drain())
				.catch(() => schedule())
		}, delay)
		timer.unref?.()
	}
	function finish(item: RegistryItem, outcome: NativeOutcome) {
		if (items.get(item.entry.id) !== item) return
		stopRepairs(item.entry.id)
		retire(item, outcome)
		items.delete(item.entry.id)
		if (!items.size) for (const observers of terminalSets) observers.delete(observeTerminal)
		prepared.delete(item.entry.id)
		calls.delete(item.entry.id)
		receipts.delete(item.entry.id)
		if (!items.size) {
			if (closed) unqueue?.()
			if (pickupTimer) clearTimeout(pickupTimer)
			pickupTimer = undefined
			unnativeClose?.()
			unnativeClose = undefined
			unretire?.()
			unretire = undefined
		}
		releaseEmptyScopes()
		if ('error' in outcome) {
			item.answer.reject(outcome.error)
			item.reply.reject(outcome.error)
		} else if (outcome.resultUnavailable) item.reply.reject(unavailableResult())
		else item.reply.resolve(outcome.result)
		notify()
	}
	// Purge cannot undo native handoff. Keep its actual outcome without publishing rows.
	function settlePurged(item: RegistryItem) {
		item.purged = true
		const local = calls.get(item.entry.id) ?? []
		const success = local.find((call) => call.status === 'fulfilled')
		if (!success && local.some((call) => call.status === 'pending')) return
		const outcome = item.outcome ?? receipts.get(item.entry.id)?.outcome
		finish(
			item,
			outcome && ('result' in outcome || !local.some((call) => call.ambiguous))
				? outcome
				: {
						error:
							item.purgeMayHaveSent || local.length
								? new WriteOutcomeUnknownError()
								: new WritesPurgedError(),
					},
		)
	}

	// Settlement follows durable terminal evidence and the local native outcome, never
	// the drain generation or lease owner. Presentation has its own refusal/run fence.
	function reconcile(touched?: Set<string>, failures: readonly SyncFailedWrite[] = cached.failed) {
		for (const item of items.values()) {
			if (item.purged) {
				settlePurged(item)
				continue
			}
			if (item.queueRetired && !item.terminal && !closed && !held && !cached.held)
				item.answer.resolve(acknowledgedWithoutResult)
			if (!item.terminal && (!touched || touched.has(item.entry.id))) {
				const row = cached.entries.find((row) => row.id === item.entry.id)
				if (
					row?.settled?.unknown ||
					failures.find((row) => row.id === item.entry.id)?.settled?.unknown
				)
					continue
				if (row && isDelivery(row)) {
					item.admitted = true
					const waiting = waitingCalls.get(row.id)
					const success = calls.get(row.id)?.find((call) => call.status === 'fulfilled')
					if (
						waiting &&
						waiting.revision === (revisions.get(row.id) ?? 0) &&
						((success && success !== waiting.call) ||
							(waiting.call.status !== 'fulfilled' && !sameAttempt(row, waiting.call)))
					)
						interruptWrite(row.id)
				} else if (item.admitted) {
					if (purging) {
						settlePurged(item)
						continue
					}
					const failure = failures.find((row) => row.id === item.entry.id)
					const own = item.outcome
					// Durable retirement can precede this SDK's delayed reply. The SDK still
					// owns the request and its reconnect replay; keep the caller attached.
					if (
						!failure &&
						!discarding.has(item.entry.id) &&
						(!own || !('result' in own) || own.resultUnavailable) &&
						calls.get(item.entry.id)?.some((call) => call.status === 'pending')
					) {
						if (!item.queueRetired) {
							item.queueRetired = true
							interruptWrite(item.entry.id)
						}
						continue
					}
					retire(
						item,
						own && 'result' in own
							? own
							: discarding.has(item.entry.id)
								? {
										error: new SyncError(
											'Write discarded; a native call already sent cannot be undone',
										),
									}
								: own &&
									  ('result' in own ||
											item.queueRetired ||
											(failure?.sentBy === own.sender && failure?.sentAttempt === own.attempt))
									? own
									: {
											error: diagnosticOutcome(failure, item.entry.id),
										},
					)
				}
			}
			if (!item.terminal || item.presenting) continue
			if (closed) {
				finish(item, item.terminal)
				continue
			}
			if ('error' in item.terminal) {
				finish(item, item.terminal)
				continue
			}
			item.owner = 'confirmation'
			if (closed || purging || held || cached.held) continue
			if (!item.confirmed) {
				item.confirmed = true
				if (!item.terminal.resultUnavailable)
					definitions.get(item.entry.fingerprint)?.confirmed(item.entry, item.terminal.result)
			}
			if (items.get(item.entry.id) !== item || closed || purging || held || cached.held) continue
			item.presenting = true
			item.answer.resolve(
				item.terminal.resultUnavailable ? acknowledgedWithoutResult : item.terminal.result,
			)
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
		let receipt = receipts.get(entry.id)
		if (!receipt) receipts.set(entry.id, (receipt = { reply: deferred<Value>() }))
		const item: RegistryItem = {
			admitted: cached.entries.some((row) => row.id === entry.id),
			entry,
			reply: receipt.reply,
			outcome: receipt.outcome,
			answer: deferred<Value | typeof acknowledgedWithoutResult>(),
			presentation: Promise.resolve(null),
			prepared: Promise.resolve(),
			owner: 'queue',
			sequence: ++sequence,
		}
		terminalSets = [...new Set([config.storage, storageIdentity, callerOwner])].map(terminalScope)
		items.set(entry.id, item)
		watchPickup()
		unnativeClose ??= config.observeClose?.(() => {
			queue.closeStoredCallers()
			// No native reply can arrive after irreversible SDK close. Release retained
			// callers and their observers, without deleting their durable commands.
			for (const retained of items.values())
				finish(retained, { error: new WriteOutcomeUnknownError() })
		})
		watchRetirement()
		for (const observers of terminalSets) observers.add(observeTerminal)
		const activation = definition.activate(
			decodeArgs(entry.args),
			entry.clientKey!,
			() => item.answer.promise,
			async () => {
				await new Promise<void>((resolve, reject) => {
					if (closed) {
						reject(new SyncError('Collection is closed'))
						return
					}
					const stop = () => {
						clearTimeout(handle)
						presentations.delete(stop)
						reject(new SyncError('Collection is closed'))
					}
					const handle = setTimeout(() => {
						presentations.delete(stop)
						resolve()
					}, config.retryMs ?? 250)
					presentations.add(stop)
					handle.unref?.()
				})
				if (closed) throw new SyncError('Collection is closed')
			},
			(cause) => {
				predictionErrors.set(entry.id, cause instanceof Error ? cause.message : String(cause))
				// Bound diagnostics independently from successfully retired writes.
				if (predictionErrors.size > (config.maxEntries ?? 1000))
					predictionErrors.delete(predictionErrors.keys().next().value!)
				notify()
			},
			entry.targets,
			() =>
				items.get(entry.id) === item &&
				!item.terminal &&
				!item.queueRetired &&
				!(item.outcome && 'result' in item.outcome) &&
				!item.removed &&
				!closed &&
				!purging,
			receipt.admission,
		)
		if ('presentation' in activation) {
			item.presentation = activation.presentation
			item.prepared = activation.prepared
		} else item.presentation = activation
		void item.presentation.catch(() => {})
		return item
	}
	function observeTerminal(
		removed: ReadonlySet<string>,
		failures: readonly SyncFailedWrite[],
		settled: readonly SettledWrite[] = [],
	) {
		observeSettled(settled)
		if (settled.length) reconcile(new Set(settled.map((row) => row.id)), failures)
		// A peer can retire a later record before preparation has activated it.
		if (removed.size) cached.entries = cached.entries.filter((entry) => !removed.has(entry.id))
		for (const item of items.values()) {
			if (item.purged) {
				settlePurged(item)
				continue
			}
			if (removed.has(item.entry.id))
				item.removed = { failure: failures.find((row) => row.id === item.entry.id) }
			// Retain bounded evidence while presentation is live. A peer can remove
			// the row before this session closes or its admission callback returns.
			if (!closed || !item.admitted || !item.removed) continue
			const { failure } = item.removed
			if (settled.some((row) => row.id === item.entry.id && row.settled.unknown)) continue
			const own = item.outcome ?? receipts.get(item.entry.id)?.outcome
			if (
				!failure &&
				(!own || !('result' in own) || own.resultUnavailable) &&
				calls.get(item.entry.id)?.some((call) => call.status === 'pending')
			) {
				item.queueRetired = true
				continue
			}
			finish(
				item,
				own &&
					('result' in own ||
						item.queueRetired ||
						(failure?.sentBy === own.sender && failure?.sentAttempt === own.attempt))
					? own
					: {
							error: diagnosticOutcome(failure, item.entry.id),
						},
			)
		}
	}
	function nativeChanged() {
		for (const item of items.values()) {
			const receipt = receipts.get(item.entry.id)
			if (receipt?.outcome) item.outcome = receipt.outcome
		}
		reconcile()
		if (!closed && !purging) {
			interrupt()
			void drain().catch(() => {})
		}
	}
	outcomeListeners.add(nativeChanged)
	let loaded = false
	function load() {
		return transact((state) => {
			// Untagged records also represented manual/mutation holds in older releases.
			if (state.held && !state.holdCause) state.holdCause = 'legacy'
			if (state.held && state.holdCause === 'query') {
				state.held = false
				delete state.holdCause
			}
			// Ledger ACKs from an earlier page have no result left to deliver.
			// Fallback landed evidence may still be awaiting an external sender.
			state.entries = state.entries.filter(
				(row) => !row.settled?.unknown || !('engine' in row && row.engine),
			)
			return state.entries
		}).then(() => {
			loaded = true
			for (const entry of cached.entries) recoveryClaims.add(entry.id)
		})
	}
	let unqueue: (() => void) | undefined
	function watchQueue() {
		if (unqueue || !config.retainOutcomes) return
		unqueue = config.storage.channel?.subscribe((message) => {
			if (
				!validInvalidation(message, config.scope) ||
				message.origin === owner ||
				message.kind !== 'queue'
			)
				return
			if (closed && !items.size) return
			void transact(() => {}, closed ? { ids: [...items.keys()] } : undefined)
				.then(() => drain())
				.catch(() => {})
		})
	}

	let boundEpoch: number | undefined
	let unretire: (() => void) | undefined
	function watchRetirement() {
		if (unretire || !items.size) return
		unretire = config.storage.channel?.subscribe((message) => {
			if (
				!validInvalidation(message, config.scope) ||
				message.kind !== 'retire' ||
				message.storageReplaced
			)
				return
			const apply = (epoch: number) => {
				if (message.epoch <= epoch) return
				retirement = new ScopeRetiredError()
				for (const item of items.values()) {
					if (calls.get(item.entry.id)?.some((call) => call.status === 'pending')) continue
					finish(item, item.outcome ?? { error: retirement })
				}
			}
			if (boundEpoch !== undefined) apply(boundEpoch)
			else void epochReady.then(apply).catch(() => {})
		})
	}
	const epochReady =
		config.scopeEpoch ?? config.storage.scopeEpoch?.(config.scope) ?? Promise.resolve(0)
	void epochReady
		.then((epoch) => {
			boundEpoch = epoch
		})
		.catch(() => {})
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
	async function reject(
		entry: DeliveryWrite,
		call: NativeCall,
		cause: unknown,
		current: ReturnType<typeof token>,
	) {
		const applied = await transact(
			(state) => {
				if (
					!active(entry.id, current) ||
					!sameAttempt(entry, call) ||
					!owns(
						state.entries.find((e) => e.id === entry.id),
						entry,
					)
				)
					return false
				state.entries = state.entries.filter((e) => e.id !== entry.id)
				state.failed.push({
					issuedBy: entry.issuedBy,
					settled: entry.issuedBy ? encodeOutcome({ error: cause }) : undefined,
					id: entry.id,
					name: entry.name,
					args: entry.originalArgs ?? entry.args,
					createdAt: entry.createdAt,
					failedAt: Date.now(),
					message: diagnosticMessage(String(cause instanceof Error ? cause.message : cause)),
					sentBy: call.sender,
					sentAttempt: call.attempt,
				})
				return true
			},
			{ ids: [entry.id] },
			(applied) => {
				if (applied) config.onRejected?.(cause)
			},
		)
		if (applied) uncertain.delete(entry.id)
		return applied
	}
	async function decide(id: string, retry: boolean) {
		const native =
			(calls.get(id) ?? []).find((call) => call.status !== 'rejected') ?? calls.get(id)?.at(-1)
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
		if (!retry) discarding.add(id)
		const decision = await transact(
			(state) => {
				if (!decisionActive()) return
				if (!retry) state.failed = state.failed.filter((e) => e.id !== id)
				const entry = state.entries.find((e) => e.id === id)
				if (!entry) return state.failed.some((e) => e.id === id) ? 'failed' : 'missing'
				if (retry && entry.settled) return 'settled'
				if (retry && isDelivery(entry)) {
					entry.delivery = 'queued'
					delete entry.owner
					delete entry.leaseUntil
				} else state.entries = state.entries.filter((e) => e.id !== id)
				return 'applied'
			},
			{ ids: [id] },
		).finally(() => discarding.delete(id))
		if (!decisionActive()) return
		if (retry && decision === 'failed')
			throw new SyncError(
				'A terminal failure is settled; invoke the named mutation again to create a new write',
			)
		if (retry && decision === 'missing') throw new SyncError('Write is no longer pending')
		uncertain.delete(id)
		const item = items.get(id)
		if (!retry && item) {
			finish(item, {
				error: new SyncError('Write discarded; a native call already sent cannot be undone'),
			})
		}
		notify()
		void drain().catch(() => {})
	}
	// This is the only native mutation handoff. Prepare all host-controlled inputs before
	// the final synchronous check; register the native call before invoking the SDK.
	function handoff(entry: DeliveryWrite, current: ReturnType<typeof token>) {
		const existing = knownCall(entry)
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
			row.sentAttempt !== entry.sentAttempt
		)
			return
		if (existing) return existing
		const result = deferred<Value>()
		const call: NativeCall = {
			promise: result.promise,
			status: 'pending',
			sender: owner,
			attempt: entry.sentAttempt!,
		}
		calls.set(entry.id, [...(calls.get(entry.id) ?? []), call])
		const receipt = receipts.get(entry.id)
		if (receipt) delete receipt.prepared
		prepared.delete(entry.id)
		const item = items.get(entry.id)
		const outcome = (value: NativeOutcome) => {
			call.status = 'result' in value ? 'fulfilled' : 'rejected'
			call.outcome = value
			if ('error' in value && !config.online()) call.ambiguous = true
			const receipt = receipts.get(entry.id)
			if (receipt && calls.get(entry.id)?.includes(call)) {
				if (!receipt.outcome || !('result' in receipt.outcome))
					receipt.outcome = { ...value, sender: call.sender, attempt: call.attempt }
			}
			if ('error' in value && value.error instanceof WriteOutcomeUnknownError) {
				receipt?.reply.reject(value.error)
			}
			if ('result' in value && receipt && !value.resultUnavailable)
				receipt.reply.resolve(value.result)
			if (receipt && calls.get(entry.id)?.includes(call)) {
				for (const listener of outcomeListeners) {
					if (listener === nativeChanged) continue
					try {
						listener()
					} catch (cause) {
						outcomeObserverError = normalizeError(cause, 'SYNC_FAILED')
					}
				}
			}
			if (item && items.get(entry.id) === item && calls.get(entry.id)?.includes(call)) {
				if (!item.outcome || !('result' in item.outcome))
					item.outcome = { ...value, sender: call.sender, attempt: call.attempt }
				if ('result' in value && !item.terminal && !closed && !purging) {
					uncertain.delete(entry.id)
					// Wake even without a native wait (for example a recovered uncertain
					// peer attempt); interrupt an in-progress landed/host callback too.
					const waiting = waitingCalls.get(entry.id)
					if (
						!waiting ||
						waiting.call !== call ||
						!active(entry.id, {
							generation,
							revision: waiting.revision,
						})
					) {
						interruptWrite(entry.id)
						void acknowledgeSuccess(item, call).catch(() => schedule())
					}
				}
				reconcile(new Set([entry.id]))
				if (closed && !call.ambiguous) {
					if (retirement) {
						finish(item, value)
						return
					}
					// Retain actual native completion even without a replacement queue.
					// A stale rejection cannot remove a newer sender/attempt or peer claim.
					const repair = () =>
						transact(
							(state) => {
								const row = state.entries.find((row) => row.id === entry.id)
								if (!row || !isCommand(row)) return
								if (
									'error' in value &&
									(!sameAttempt(row, call) || (row.owner !== owner && !row.settled?.unknown))
								)
									return
								if ('error' in value) receipt?.reply.reject(value.error)
								storeOutcome(state, row, value)
								if ('error' in value)
									state.entries = state.entries.filter((entry) => entry.id !== row.id)
								if ('error' in value)
									state.failed.push({
										issuedBy: row.issuedBy,
										settled: row.issuedBy ? encodeOutcome(value) : undefined,
										id: entry.id,
										name: entry.name,
										args: entry.originalArgs ?? entry.args,
										createdAt: entry.createdAt,
										failedAt: Date.now(),
										message: diagnosticMessage(
											String(value.error instanceof Error ? value.error.message : value.error),
										),
										sentBy: call.sender,
										sentAttempt: call.attempt,
									})
							},
							{ ids: [entry.id] },
						)
					let retries = 0,
						stopped = false,
						repairTimer: ReturnType<typeof setTimeout> | undefined
					const stops = repairs.get(entry.id) ?? new Set<() => void>()
					repairs.set(entry.id, stops)
					const stop = () => {
						if (stopped) return
						stopped = true
						if (repairTimer) clearTimeout(repairTimer)
						stops.delete(stop)
						if (!stops.size) repairs.delete(entry.id)
					}
					stops.add(stop)
					const retry = () => {
						if (stopped || items.get(entry.id) !== item) return
						void repair().then(
							() => {
								rejectUnavailableResult(item, call)
								stop()
							},
							(cause) => {
								if (stopped || items.get(entry.id) !== item) return
								if (cause instanceof ScopeRetiredError) {
									finish(item, value)
									return
								}
								repairTimer = setTimeout(
									retry,
									Math.min(30000, (config.retryMs ?? 250) * 2 ** Math.min(retries++, 7)),
								)
								repairTimer.unref?.()
							},
						)
					}
					retry()
				}
			}
		}
		void call.promise.then(
			(result) => outcome({ result, resultUnavailable: call.resultUnavailable }),
			(error) => outcome({ error }),
		)
		try {
			const pending = config.trace
				? config.trace.invoke(entry.id, owner, call.attempt, entry.name, () =>
						config.execute(ref, args),
					)
				: config.execute(ref, args)
			result.resolve(
				pending.catch((cause) => {
					if (
						config.serverLedger &&
						entry.engine &&
						isSyncEngineAcknowledgement(cause) &&
						cause.data.clientId === entry.engine.clientId &&
						cause.data.seq === entry.engine.seq
					) {
						// Presence matters: null, false, zero and empty strings are exact results.
						if (Object.hasOwn(cause.data, 'result')) {
							const value = cause.data.result
							if (value !== undefined && outcomeBytes(convexToJson(value)) <= 8 * 1024) return value
						}
						// Null is internal refresh signalling only, never a fabricated typed caller result.
						call.resultUnavailable = true
						return null
					}
					throw cause
				}),
			)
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
			row.sentAttempt === entry.sentAttempt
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
		await saving
		await acknowledgeKnownSuccesses()
		if (!currentRun()) return
		await saving
		if (!currentRun() || !config.online()) return
		await transact((state) => state.entries)
		if (!currentRun()) return
		// Poll a peer's durable hold only while something waits on it: a pending row, or a
		// local item whose acknowledged result still has to be presented after the hold lifts.
		if (cached.held && !held && (items.size > 0 || cached.entries.some(isDelivery))) schedule()
		const blocked = new Set<string>()
		for (const raw of cached.entries.slice()) {
			if (!isDelivery(raw)) continue
			const current = token(raw.id)
			let entry = raw
			const definition = definitions.get(entry.fingerprint)
			if (!definition || entry.targets.some((target) => blocked.has(target))) {
				schedule()
				if (config.serverLedger || entry.engine) {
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
						(candidate.leaseUntil ?? 0) > Date.now() &&
						!recoveryClaims.has(entry.id)
					)
						return false
					if (candidate.delivery === 'sent') candidate.sentBy ??= candidate.owner
					candidate.owner = owner
					candidate.leaseUntil = Date.now() + 5000
					return structuredClone(candidate)
				},
				{ ids: [entry.id] },
			)
			if (!currentRun() || !active(entry.id, current)) return
			if (!claim || cached.held) {
				if (!closed && !held) schedule()
				if (config.serverLedger || entry.engine) break
				for (const target of entry.targets) blocked.add(target)
				continue
			}
			entry = claim
			recoveryClaims.delete(entry.id)
			const recovered = knownCall(entry)
			if (entry.engine && recovered?.status === 'rejected' && recovered.ambiguous) {
				// A transport rejection while offline is not a terminal server refusal.
				// Ledger recovery can safely resend this envelope; never forget a live or successful attempt.
				calls.set(
					entry.id,
					(calls.get(entry.id) ?? []).filter((call) => call !== recovered),
				)
				const item = items.get(entry.id)
				if (item?.outcome && sameAttempt(entry, item.outcome)) item.outcome = undefined
				uncertain.delete(entry.id)
			}
			const previousUncertainty = uncertain.get(entry.id)
			if (
				previousUncertainty &&
				(previousUncertainty.sentBy !== entry.sentBy ||
					previousUncertainty.sentAttempt !== entry.sentAttempt)
			)
				uncertain.delete(entry.id)
			const stopRenewing = renew(entry, current)
			try {
				if (
					!entry.engine &&
					entry.delivery === 'sent' &&
					!knownCall(entry) &&
					!(
						receipts.get(entry.id)?.prepared &&
						sameAttempt(entry, receipts.get(entry.id)!.prepared!)
					) &&
					!(entry.sentBy === owner && prepared.get(entry.id) === current.revision)
				) {
					let landed: boolean | undefined
					try {
						landed = await wait(definition.landed(entry), entry.id, current)
						if (!active(entry.id, current)) return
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
					if (landed !== true) {
						schedule()
						for (const target of entry.targets) blocked.add(target)
						if (!uncertain.has(entry.id)) {
							uncertain.set(entry.id, { sentBy: entry.sentBy, sentAttempt: entry.sentAttempt })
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
						const removed = await updateOwned(entry, current, (state, row) => {
							storeOutcome(state, row, { result: null, resultUnavailable: true })
						})
						if (!active(entry.id, current) || !removed) return

						continue
					}
				}
				if (uncertain.has(entry.id) && knownCall(entry)?.status !== 'fulfilled') {
					schedule()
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
						if (!knownCall(entry)) {
							row.sentBy = owner
							row.sentAttempt = crypto.randomUUID()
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
				// The sent intent has committed. Registry-bound storage keeps its existing
				// transaction lock across this synchronous SDK invocation, so retirement
				// cannot commit between the epoch comparison and native handoff.
				const call =
					knownCall(entry) ??
					(config.storage.handoff
						? await config.storage.handoff(config.scope, () => handoff(entry, current))
						: handoff(entry, current))
				if (!call) return
				const waiting = { call, revision: current.revision }
				waitingCalls.set(entry.id, waiting)
				try {
					await wait(call.promise, entry.id, current)
				} catch (cause) {
					if (!active(entry.id, current)) return
					if (!config.online()) {
						call.ambiguous = true
						error = cause
						uncertain.set(entry.id, { sentBy: entry.sentBy, sentAttempt: entry.sentAttempt })
						notify()
						throw cause
					}
					if (!(await reject(entry, call, cause, current))) return
					continue
				} finally {
					if (waitingCalls.get(entry.id) === waiting) waitingCalls.delete(entry.id)
				}
				if (!active(entry.id, current)) return
				// Retry storage independently from the already settled native call. Never resend on ack failure.
				const acknowledged = await acknowledgeSuccess(item, call)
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
				if (requested && !closed && (hasSuccessfulWork() || (!held && config.online())))
					void drain().catch(() => {})
			})
		running = task
		void running.catch(() => {})
		return running
	}
	async function prepare() {
		await ready
		for (const captured of cached.entries.filter(isDelivery)) {
			if (closed || purging) return
			// An earlier activation can await its saved base while this record settles.
			const entry = cached.entries.find((row) => row.id === captured.id)
			if (!entry || !isDelivery(entry)) continue
			if (config.canPrepare?.(entry.targets) === false) continue
			// Preparation follows durable issue order, even if a cross-collection
			// proposal has to wait for another source's restored base.
			const item = activate(entry)
			try {
				await item?.prepared
			} catch (cause) {
				// Settlement cancels an unfinished prediction, not the remaining replay.
				if (items.get(entry.id) === item && !item?.terminal && !item?.removed) throw cause
			}
		}
	}
	const queue = {
		hasCallers: () => items.size > 0,
		/** Bind the raw adapter identity before deferred storage becomes ready. */
		// oxlint-disable-next-line anti-slop/no-object-parameters -- The owner is an opaque WeakMap identity, never parsed.
		bindCallerOwner(owner: object, storage?: SyncPersistence) {
			if (owner === callerOwner && (!storage || storage === storageIdentity)) return
			const logical = logicalScope(owner)
			// Enqueue can activate before readiness. Keep its already-returned reply
			// and subscriptions when joining the resolved adapter's existing owner.
			for (const [id, receipt] of receipts) logical.receipts.set(id, receipt)
			for (const [id, local] of calls)
				logical.calls.set(id, [...(logical.calls.get(id) ?? []), ...local])
			for (const listener of outcomeListeners) logical.listeners.add(listener)
			const observing = terminalSets.some((observers) => observers.has(observeTerminal))
			for (const observers of terminalSets) observers.delete(observeTerminal)
			callerOwner = owner
			storageIdentity = storage ?? storageIdentity
			if (storage) config.trace?.bindStorage(config.storage, storage)
			;({ receipts, calls, listeners: outcomeListeners } = logical)
			terminalSets = [...new Set([config.storage, storageIdentity, callerOwner])].map(terminalScope)
			if (observing) for (const observers of terminalSets) observers.add(observeTerminal)
		},
		needsPreparation() {
			if (![...definitions.values()].some((definition) => definition.optimistic)) return false
			// The initial load already owns this read; a known-empty queue needs no barrier.
			if (!loaded) return true
			return cached.entries.some(
				(entry) => isDelivery(entry) && definitions.get(entry.fingerprint)?.optimistic,
			)
		},
		prepare,
		register(key: string, definition: DeliveryDefinition) {
			definitions.set(key, definition)
			watchQueue()
			void ready
				.then(() => {
					if (definitions.get(key) !== definition) return
					// Local replay must also run offline, when delivery cannot drain.
					if (definition.optimistic) void prepare().catch(() => {})
					return drain()
				})
				.catch(() => {})
		},
		unregister(key: string) {
			definitions.delete(key)
		},
		enqueue(
			key: string,
			name: string,
			args: DefaultFunctionArgs,
			clientKey?: string,
			admission?: AdmissionRequest,
		) {
			const unavailable = config.admissionError?.()
			if (unavailable !== undefined) return rejectedDeliveryReply(unavailable)
			if (closed || purging)
				return rejectedDeliveryReply(new SyncError('Collection is closed or purging'))
			const definition = definitions.get(key)
			if (!definition) return rejectedDeliveryReply(new SyncError('Mutation is not registered'))
			const stored = deferred<void>()
			admissions.add(stored.promise)
			void stored.promise.finally(() => admissions.delete(stored.promise)).catch(() => {})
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
				clientKey: clientKey ?? 'sync:local:' + id,
			}
			if (config.retainOutcomes) entry.issuedBy = owner
			const current = token(id),
				admittedIn = admissionGeneration
			if (admission) receipts.set(id, { reply: deferred<Value>(), admission })
			const item = activate(entry)!
			config.trace?.track(
				id,
				config.scope,
				config.traceClient ?? callerOwner,
				config.storage,
				config.traceStorageDeferred && storageIdentity === config.storage
					? undefined
					: storageIdentity,
				item.reply.promise,
			)
			item.owner = 'saving'
			// Prediction may declare explicit cross-collection targets synchronously during activation.
			entry.targets = [...definition.targets]
			receipts.get(id)!.issuedBy = entry.issuedBy
			watchPickup()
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
							// Queue admission already captured this lifetime; a terminal close may finish its save.
							if (admission) checkAdmission(admission, 'commit', true, true)
							if (config.serverLedger) {
								if (!state.engine || !Number.isSafeInteger(state.engine.next))
									throw new SyncError('Server ledger sequence exhausted')
								entry.engine = { clientId: state.engine.clientId, seq: state.engine.next++ }
							}
							if (state.held || held) throw new SyncError('Writes are held after refusal')
							const budget = admissionBudget(state)
							if (
								budget.count >= (config.maxEntries ?? 1000) ||
								budget.bytes + outboxCharge(entry) > (config.maxBytes ?? 4000000)
							)
								throw new SyncError('Write queue bounds exceeded')
							state.entries.push(entry)
							return true
						},
						{ ids: [id] },
					),
				)
				.then(
					(admitted) => {
						if (!admitted) {
							stored.reject(
								purging || item.purged
									? new WritesPurgedError()
									: new SyncError('Write admission cancelled'),
							)
							if (purging || item.purged) return
							finish(item, { error: new SyncError('Write admission cancelled') })
							return
						}
						const receipt = receipts.get(id)
						if (receipt) receipt.admission = undefined
						stored.resolve()
						item.owner = 'queue'
						if (!active(id, current)) return
						void drain().catch(() => {})
					},
					(cause) => {
						stored.reject(writeError(cause))
						finish(item, { error: cause })
					},
				)
			notify()
			return Object.assign(item.reply.promise, { stored: stored.promise })
		},
		async flush() {
			await ready
			await Promise.allSettled(admissions)
			await saving
			await Promise.all([...items.values()].map((item) => item.prepared))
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
		hold(cause: 'mutation' | 'manual' = 'manual') {
			held = true
			holdCause = cause
			admissionGeneration++
			invalidate()
			void transact((state) => {
				state.held = true
				state.holdCause = cause
			}, {}).catch(() => {})
			notify()
		},
		async resume() {
			held = false
			await transact((state) => {
				state.held = false
				delete state.holdCause
			}, {})
			await drain()
		},
		retryWrite: (id: string) => decide(id, true),
		discardWrite: (id: string) => decide(id, false),
		async clearFailed() {
			await transact(
				(state) => {
					state.failed = state.failed.filter((row) => {
						if (!row.settled) return false
						row.args = ''
						row.name = ''
						row.message = ''
						row.settled.diagnostic = false
						return true
					})
				},
				{ failed: true },
			)
		},
		beginPurge,
		async purge(erased?: StorageErasureResult) {
			beginPurge()
			if (erased) {
				for (const item of items.values()) item.purgeMayHaveSent = item.admitted
			} else
				await transact((state) => {
					for (const item of items.values()) {
						const row = state.entries.find((row) => row.id === item.entry.id)
						// A missing admitted row may already have been sent and removed by a peer.
						item.purgeMayHaveSent = row
							? isDelivery(row) &&
								row.delivery === 'sent' &&
								!(row.sentBy === owner && prepared.has(row.id))
							: item.admitted
					}
					state.entries = []
					state.failed = []
					state.held = false
					delete state.holdCause
				})
			held = false
			purging = false
			uncertain.clear()
			predictionErrors.clear()
			for (const item of items.values()) settlePurged(item)
			notify()
		},
		/** Terminal host close settles unsent callers without cancelling durable commands. */
		closeStoredCallers() {
			for (const item of items.values()) {
				if (calls.get(item.entry.id)?.length || item.entry.delivery === 'sent') {
					item.reply.reject(
						item.outcome && 'result' in item.outcome
							? unavailableResult()
							: new WriteOutcomeUnknownError(
									'The kit closed before its mutation result arrived; the server outcome is unknown',
								),
					)
					continue
				}
				const error = Object.assign(
					new SyncError(
						'The kit is closed; this write is still stored and will be sent on the next open',
					),
					{ code: 'WRITE_STORED_ON_CLOSE' },
				)
				if (receipts.get(item.entry.id)?.prepared) item.reply.reject(error)
				else finish(item, { error })
			}
		},
		async close(cause?: Error) {
			closed = true
			stopRepairs()
			if (!items.size) unqueue?.()
			retirement ??= cause
			if (retirement) {
				for (const item of items.values()) {
					if (calls.get(item.entry.id)?.some((call) => call.status === 'pending')) continue
					finish(item, item.outcome ?? { error: retirement })
				}
			} else if (items.size) {
				for (const observers of terminalSets) observers.add(observeTerminal)
			}
			outcomeListeners.delete(nativeChanged)
			if (failedTimer) clearTimeout(failedTimer)
			for (const stop of presentations) stop()
			invalidate()
			if (timer) clearTimeout(timer)
			for (const item of items.values()) item.answer.reject(new SyncError('Collection is closed'))
			await Promise.allSettled(admissions)
			await saving
			observeTerminal(new Set(), [])
			releaseEmptyScopes()
			for (const row of cached.entries) {
				if (!isDelivery(row) || row.sentBy !== owner || !row.sentAttempt || !prepared.has(row.id))
					continue
				const receipt = receipts.get(row.id)
				if (receipt) receipt.prepared = { sender: owner, attempt: row.sentAttempt }
			}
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
				if (!item.purged && (!item.terminal || !item.entry.issuedBy) && !rows.has(item.entry.id))
					rows.set(item.entry.id, {
						...publicWrite(item.entry),
						status: item.owner === 'saving' ? 'saving' : 'confirming',
					})
			const storageError = config.admissionError?.()
			const failure = error ?? storageError ?? outcomeObserverError
			const online = config.transportOnline?.() ?? config.online()
			const storageUnavailable =
				(storageError !== undefined &&
					(!(storageError instanceof ScopeRetiredError) || storageError.storageReplaced)) ||
				error instanceof PersistenceUnavailableError
			const paused = config.pauseReason?.()
			const pauseReason = ((): KitWriteState['pauseReason'] => {
				if (storageUnavailable) return 'storage'
				if (closed || paused === 'scope') return 'scope'
				if (held || cached.held) return 'held'
				if (!online) return config.transportConnecting?.() ? 'confirming' : 'offline'
				if (paused && paused !== 'none') return paused
				if (!config.online()) return 'confirming'
				const pending = cached.entries.filter(isDelivery)
				const blocked = new Set<string>()
				let advancing = false
				for (const entry of pending) {
					const available =
						definitions.has(entry.fingerprint) &&
						!uncertain.has(entry.id) &&
						!entry.targets.some((target) => blocked.has(target)) &&
						(!entry.owner ||
							entry.owner === owner ||
							(entry.leaseUntil ?? 0) <= Date.now() ||
							recoveryClaims.has(entry.id))
					if (available) {
						advancing = true
						break
					}
					if (config.serverLedger || entry.engine) break
					for (const target of entry.targets) blocked.add(target)
				}
				return pending.length && !advancing ? 'preparing' : 'none'
			})()
			const value = {
				online,
				canDeliver: pauseReason === 'none' && config.online(),
				pauseReason,
				storageUnavailable,
				held: held || cached.held,
				holdCause: held ? holdCause : cached.held ? cached.holdCause : undefined,
				pendingCount: rows.size,
				pending: [...rows.values()],
				predictionErrors: [...predictionErrors].map(([id, message]) => ({ id, message })),
				failed: retainedFailures(cached.failed),
				error: failure,
			}
			const key = JSON.stringify({ ...value, error: undefined })
			if (snapshot && snapshotKey === key && snapshotError === failure) return snapshot
			snapshot = value
			snapshotKey = key
			snapshotError = failure
			return snapshot
		},
		subscribe(listener: () => void) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
	return queue
}
export function decodeArgs(value: string): DefaultFunctionArgs {
	// SAFETY: only Convex mutation args are encoded into outbox argument fields.
	return jsonToConvex(JSON.parse(value)) as DefaultFunctionArgs
}
function isDelivery(entry: SyncQueuedWrite): entry is DeliveryWrite {
	return !entry.settled && isCommand(entry)
}
function isCommand(entry: SyncQueuedWrite): entry is DeliveryWrite {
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
		reject = (cause) => no(writeError(cause))
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}

function unavailableResult() {
	return new WriteOutcomeUnknownError(
		'Write was already retired; its original native result is unavailable',
	)
}
