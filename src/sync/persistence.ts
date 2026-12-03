import { ScopeRetiredError } from './opened-scopes'
import { MemoryOutbox, type OutboxSelection } from './outbox-records'
import { type SyncOutboxState } from './outbox-state'
import type { SyncInvalidationChannel } from './channel'
import { refusalForStorage } from './refusal'
/** Atomic scope storage. Writes, eviction and metadata changes commit together.
 * Markers survive remove/purge until explicitly acknowledged with unmark.
 * mark must run independently of caller payload queues. Each write rechecks markers
 * atomically at admission/commit, including writes invoked before the marker.
 * Conformance for drivers with internal deadlines must include a never-settling backend:
 * every operation rejects by its deadline, and late release cannot commit effects.
 * Every call must settle; drivers reject on their own host-controlled timeout.
 * The core has no timeout/cancellation protocol: never-settling calls can block lifecycle
 * and recovery indefinitely. Effects must remain ordered (especially mark/unmark), even
 * on timeout; late effects must not overtake later markers. Grouped marks are atomic,
 * and resolved marker writes provide the durability promised by this driver.
 * mark returns fresh generation receipts and markerVersions reads an atomic snapshot.
 * Conditional unmark removes only the expected generation; stale acknowledgements are no-ops.
 * Policy time clamps to a persisted scope high-water; rollback freezes TTL until catch-up.
 * Callers retain exact-key markers until preceding writes drain and deletion completes.
 * Keys returned by snapshotRefusalIdentity are durable refusal tombstones: read (even
 * without policy) and write must atomically reject every covered storage key. Removing
 * snapshots must retain these tombstones. Only an authoritative grant or scope purge
 * acknowledges them. Session recovery must not acknowledge them as completed deletions.
 */
export interface SyncPersistence {
	/** Privacy cleanup only: erase the entire backing store if its protocol is unknown.
	 * Does not inspect payloads. Ordinary operations must still refuse that protocol. */
	eraseIncompatibleStorage?(): Promise<StorageErasureResult | undefined>
	/** Explicitly recover an unavailable connection before starting a new session.
	 * No failed operation is replayed. Healthy connections may leave this as a no-op;
	 * an adapter explicitly closed by its owner may reject. */
	reopen?(): Promise<void>
	/** Device-wide IDs only, partitioned by deployment within this adapter's storage. */
	readonly scopeRegistry?: ScopeRegistryPersistence
	/** Return a driver whose scope effects atomically compare this durable lifetime.
	 * A mismatch rolls back and rejects with ScopeRetiredError. No pre-read approximation. */
	withScopeEpoch?(scope: string, epoch: number): SyncPersistence
	/** Registry-bound native invocation: keep retirement excluded until the synchronous
	 * callback returns. The command's sent intent must already have committed. Never
	 * await the native result in the callback. Absent for registry-free sessions. */
	handoff?<T>(scope: string, invoke: () => T): Promise<T>
	/** Bind once to the epoch of the wrapper lifetime. */
	readonly scopeEpoch?: (scope: string) => Promise<number>
	/** Persistent means committed queue bytes survive reopening this driver; hosts still own encryption/backup. Omitted is conservatively memory-only. */
	readonly durability?: 'persistent' | 'memory'
	/** Optional queue capability. Atomic across connections to this scope; rollback on throw.
	 * It is independent of snapshot budgets/purge. Return detached values. Callbacks are synchronous.
	 * Queue calls must settle under the same driver deadline contract as snapshots. */
	outbox?<T>(
		scope: string,
		change: (state: SyncOutboxState) => T,
		select?: OutboxSelection,
	): Promise<T>

	readonly channel?: SyncInvalidationChannel
	read(scope: string, key: string, policy?: RestorePolicy): Promise<string | undefined>
	write(scope: string, key: string, snapshot: string, policy?: RetentionPolicy): Promise<Admission>
	remove(scope: string, key: string): Promise<void>
	purge(scope: string): Promise<void | StorageErasureResult>
	entries(scope: string): Promise<SnapshotEntry[]>
	mark(scope: string, ...keys: (string | null)[]): Promise<void | MarkerVersion[]>
	markerVersions(scope: string): Promise<MarkerVersion[]>
	pending(scope: string): Promise<(string | null)[]>
	unmark(scope: string, key: string | null, expected?: string | null): Promise<void>
}
export interface ScopeRegistryPersistence {
	/** Commit epoch, scope marker, payload purge and queue hold/cleanup together across
	 * connections. A retirement with a superseded expected epoch has no effects. */
	transition(
		scope: string,
		kind: 'activate' | 'retire',
		expectedEpoch?: number,
	): Promise<ScopeTransitionResult | undefined>
	/** Durable per-scope monotonic epoch; payload purge must never reset it. */
	epoch(scope: string): Promise<number>
	advanceEpoch(scope: string): Promise<number>
	register(deployment: string, scope: string): Promise<void>
	list(deployment: string): Promise<string[]>
}
export type StorageErasureResult = { code: 'STORAGE_ERASED'; storageErased: true }
export type ScopeTransitionResult = {
	epoch: number
	retirementEpoch?: number
	code?: 'STORAGE_ERASED'
	storageErased?: true
}

/** Shared transition policy; adapters apply the plan inside their storage transaction. */
export function planScopeTransition(
	epoch: number,
	kind: 'activate' | 'retire',
	marked: boolean,
	meta: { held: boolean; holdCause?: SyncOutboxState['holdCause']; count?: number; bytes?: number },
) {
	const purge = kind === 'retire' || marked || meta.holdCause === 'retired'
	if (purge) {
		meta.count = 0
		meta.bytes = 0
		if (kind === 'retire') {
			meta.held = true
			meta.holdCause = 'retired'
		} else if (meta.holdCause === 'retired') {
			meta.held = false
			delete meta.holdCause
		}
	}
	return {
		purge,
		// Opening another session of an active scope must preserve existing bindings.
		epoch: epoch + (kind === 'activate' ? (purge ? 2 : 0) : 1),
		retirementEpoch: purge ? epoch + 1 : undefined,
	}
}
export type MarkerVersion = { key: string | null; generation: string }
export type RestorePolicy = { now: number; ttlMs: number }
export type SnapshotEntry = { key: string; bytes: number; usedAt: number }
export type RetentionPolicy = {
	now: number
	maxEntries: number
	maxBytes: number
	maxEntryBytes: number
	ttlMs: number
}
export type Admission = { admitted: boolean; evicted: string[] }

/** Shared admission calculation; drivers apply the entire plan atomically. */
export function admission(
	entries: SnapshotEntry[],
	key: string,
	bytes: number,
	policy?: RetentionPolicy,
): Admission {
	if (!policy) return { admitted: true, evicted: [] }
	const evicted = entries
		.filter((entry) => policy.now - entry.usedAt >= policy.ttlMs)
		.map((entry) => entry.key)
	if (bytes > policy.maxEntryBytes || bytes > policy.maxBytes || policy.maxEntries === 0) {
		if (entries.some((entry) => entry.key === key) && !evicted.includes(key)) evicted.push(key)
		return { admitted: false, evicted }
	}
	const remaining = entries
		.filter((entry) => entry.key !== key && !evicted.includes(entry.key))
		.sort((a, b) => a.usedAt - b.usedAt || a.key.localeCompare(b.key))
	let total = remaining.reduce((sum, entry) => sum + entry.bytes, bytes)
	while (remaining.length + 1 > policy.maxEntries || total > policy.maxBytes) {
		const victim = remaining.shift()!
		total -= victim.bytes
		evicted.push(victim.key)
	}
	return { admitted: true, evicted }
}

/** Memory-only storage. Reuse the instance to restore across sessions. */
export function memoryAdapter(): SyncPersistence {
	const opened = new Map<string, Set<string>>()
	const epochs = new Map<string, number>()
	const queues = new Map<string, MemoryOutbox>()
	const scopes = new Map<string, Map<string, SnapshotEntry & { snapshot: string }>>()
	const markers = new Map<string, Map<string | null, string>>()
	const clocks = new Map<string, number>()
	function clock(scope: string, now: number) {
		const current = Math.max(now, clocks.get(scope) ?? now)
		clocks.set(scope, current)
		return current
	}
	function driver(boundScope?: string, boundEpoch?: number): SyncPersistence {
		function check(scope: string) {
			if (
				boundScope !== undefined &&
				(scope !== boundScope || (epochs.get(scope) ?? 0) !== boundEpoch)
			)
				throw new ScopeRetiredError()
		}
		return {
			withScopeEpoch: (scope, epoch) => driver(scope, epoch),
			durability: 'memory',
			scopeRegistry: {
				async transition(scope, kind, expectedEpoch) {
					const epoch = epochs.get(scope) ?? 0
					if (expectedEpoch !== undefined && epoch !== expectedEpoch) return
					let queue = queues.get(scope)
					if (!queue) queues.set(scope, (queue = new MemoryOutbox()))
					// MemoryOutbox.run and every map change below are synchronous, with no await.
					return queue.run(undefined, (state) => {
						const plan = planScopeTransition(
							epoch,
							kind,
							markers.get(scope)?.has(null) ?? false,
							state,
						)
						if (plan.purge) {
							state.entries = []
							state.failed = []
							scopes.delete(scope)
							if (kind === 'retire') {
								let pending = markers.get(scope)
								if (!pending) markers.set(scope, (pending = new Map()))
								pending.set(null, crypto.randomUUID())
							} else markers.get(scope)?.delete(null)
						}
						epochs.set(scope, plan.epoch)
						return { epoch: plan.epoch, retirementEpoch: plan.retirementEpoch }
					})
				},
				async epoch(scope) {
					return epochs.get(scope) ?? 0
				},
				async advanceEpoch(scope) {
					const epoch = (epochs.get(scope) ?? 0) + 1
					epochs.set(scope, epoch)
					return epoch
				},
				async register(deployment, scope) {
					let scopes = opened.get(deployment)
					if (!scopes) opened.set(deployment, (scopes = new Set()))
					scopes.add(scope)
				},
				async list(deployment) {
					return [...(opened.get(deployment) ?? [])]
				},
			},
			async outbox(scope, change, select) {
				check(scope)
				let queue = queues.get(scope)
				if (!queue) queues.set(scope, (queue = new MemoryOutbox()))
				return queue.run(select, change)
			},
			async read(scope, key, policy) {
				check(scope)
				if (markers.get(scope)?.has(refusalForStorage(key)!)) return
				if (policy) policy = { ...policy, now: clock(scope, policy.now) }
				const entry = scopes.get(scope)?.get(key)
				if (entry && policy) {
					if (markers.get(scope)?.has(null) || markers.get(scope)?.has(key)) return
					if (policy.now - entry.usedAt >= policy.ttlMs) {
						const entries = scopes.get(scope)
						entries?.delete(key)
						if (entries?.size === 0) scopes.delete(scope)
						return
					}
					entry.usedAt = policy.now
				}
				return entry?.snapshot
			},
			async write(scope, key, snapshot, policy) {
				check(scope)
				if (
					markers.get(scope)?.has(null) ||
					markers.get(scope)?.has(key) ||
					markers.get(scope)?.has(refusalForStorage(key)!)
				)
					return { admitted: false, evicted: [] }
				if (policy) policy = { ...policy, now: clock(scope, policy.now) }
				const entries = new Map(scopes.get(scope))
				const bytes = new TextEncoder().encode(snapshot).byteLength
				const plan = admission([...entries.values()], key, bytes, policy)
				for (const victim of plan.evicted) entries.delete(victim)
				if (plan.admitted)
					entries.set(key, { key, snapshot, bytes, usedAt: policy?.now ?? Date.now() })
				if (entries.size) scopes.set(scope, entries)
				else scopes.delete(scope)
				return plan
			},
			async remove(scope, key) {
				check(scope)
				const entries = scopes.get(scope)
				entries?.delete(key)
				if (entries?.size === 0) scopes.delete(scope)
			},
			async purge(scope) {
				check(scope)
				scopes.delete(scope)
			},
			async entries(scope) {
				check(scope)
				return [...(scopes.get(scope)?.values() ?? [])].map(({ key, bytes, usedAt }) => ({
					key,
					bytes,
					usedAt,
				}))
			},

			async mark(scope, ...keys) {
				check(scope)
				let pending = markers.get(scope)
				if (!pending) {
					pending = new Map()
					markers.set(scope, pending)
				}
				const result = Array.from(new Set(keys), (key) => ({
					key,
					generation: crypto.randomUUID(),
				}))
				for (const { key, generation } of result) pending.set(key, generation)
				return result
			},
			async pending(scope) {
				check(scope)
				return [...(markers.get(scope)?.keys() ?? [])]
			},
			async markerVersions(scope) {
				check(scope)
				return [...(markers.get(scope) ?? [])].map(([key, generation]) => ({ key, generation }))
			},
			async unmark(scope, key, expected) {
				check(scope)
				const pending = markers.get(scope)
				if (expected !== undefined && (pending?.get(key) ?? null) !== expected) return
				pending?.delete(key)
				if (pending?.size === 0) markers.delete(scope)
			},
		}
	}
	return driver()
}

/** Run against a disposable store. Throws when a driver violates the contract.
 * Sequential checks cannot impose settlement deadlines on a hung driver or prove
 * crash durability or arbitrary concurrent effect ordering. Checks include stale marker
 * acknowledgement and clock-regression guards. Use checkPersistenceReport on device for a bounded report.
 */
export async function checkPersistence(driver: SyncPersistence): Promise<void> {
	return persistenceCheck(driver, () => {})
}
export type PersistenceCleanup = {
	status: 'pending' | 'passed' | 'failed'
	scopes: readonly string[]
	failures: { scope: string; operation: string; message: string }[]
}
/** Internal observer lets the bounded device report describe unfinished cleanup. */
export async function persistenceCheck(
	driver: SyncPersistence,
	observe: (cleanup: PersistenceCleanup) => void,
): Promise<void> {
	const scope = 'cvx-kit/conformance/' + crypto.randomUUID()
	const other = scope + '/other'
	const cleanup: PersistenceCleanup = { status: 'pending', scopes: [scope, other], failures: [] }
	observe(cleanup)
	const { runPersistenceCheck } = await import('./persistence-check')
	return runPersistenceCheck(driver, observe, cleanup)
}
