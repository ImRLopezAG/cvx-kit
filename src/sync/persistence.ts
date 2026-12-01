import { ScopeRetiredError } from './opened-scopes'
import { MemoryOutbox, outboxCharge, type OutboxSelection } from './outbox-records'
import { type SyncOutboxState } from './outbox-state'
import type { SyncInvalidationChannel } from './channel'
import { refusalForStorage, refusalIdentity } from './refusal'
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
	purge(scope: string): Promise<void>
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
export type ScopeTransitionResult = { epoch: number; retirementEpoch?: number }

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
	let original: unknown
	let failed = false
	const cleanup: PersistenceCleanup = { status: 'pending', scopes: [scope, other], failures: [] }
	observe(cleanup)
	const knownMarkers = new Set<string | null>(['new', 'one', 'two', 'owned', null])
	const envelope = '{"page":[],"continueCursor":"","isDone":true,"splitCursor":null}'
	try {
		if (driver.outbox) {
			const item = { id: 'queued', name: 'test:write', args: '{}', fingerprint: 'v1', createdAt: 1 }
			await driver.outbox(scope, (state) => {
				state.entries.push(item)
			})
			const queued = await driver.outbox(scope, (state) => state.entries)
			if (
				queued.length !== 1 ||
				queued[0].id !== 'queued' ||
				(await driver.outbox(other, (state) => state.entries)).length
			)
				throw new Error('Persistence outbox scope/admission contract failed')
			queued.length = 0
			let rejected = false
			try {
				await driver.outbox(scope, (state) => {
					state.entries.length = 0
					throw new Error('outbox rollback')
				})
			} catch {
				rejected = true
			}
			await driver.purge(scope)
			if (!rejected || (await driver.outbox(scope, (state) => state.entries)).length !== 1)
				throw new Error('Persistence outbox atomicity/isolation contract failed')
			await driver.outbox(scope, (state) => {
				state.entries.push({ ...item, id: 'second', clientKey: 'sync:local:second' })
			})
			const metadata = await driver.outbox(
				scope,
				(state) => ({ n: state.entries.length, count: state.count, bytes: state.bytes }),
				{},
			)
			if (metadata.n !== 0 || metadata.count !== 2 || !(metadata.bytes! > 0))
				throw new Error('Persistence outbox record selection/accounting contract failed')
			const selected = await driver.outbox(
				scope,
				(state) => {
					if (state.entries.length !== 1 || state.entries[0].id !== 'queued')
						throw new Error('Persistence outbox head selection failed')
					state.entries[0].owner = 'claim'
					return state.entries[0]
				},
				{ head: true },
			)
			selected.owner = 'escaped'
			const exact = await driver.outbox(scope, (state) => state.entries, {
				clientKeys: ['sync:local:second'],
			})
			if (exact.length !== 1 || exact[0].id !== 'second')
				throw new Error('Persistence outbox client selection failed')
			await driver.outbox(
				scope,
				(state) => {
					state.entries = []
				},
				{ ids: ['queued'] },
			)
			const remaining = await driver.outbox(scope, (state) => state.entries)
			if (remaining.length !== 1 || remaining[0].id !== 'second')
				throw new Error('Persistence outbox selected removal erased a peer record')
			await driver.outbox(scope, (state) => {
				state.failed.push({
					id: 'failed',
					name: item.name,
					args: item.args,
					message: 'rejected',
					createdAt: 1,
				})
			})
			await driver.outbox(
				scope,
				(state) => {
					if (state.entries.length || state.failed.length !== 1 || state.failed[0].id !== 'failed')
						throw new Error('Persistence outbox failed selection contract failed')
					state.failed = []
				},
				{ failed: true },
			)
			const afterFailed = await driver.outbox(scope, (state) => state)
			if (
				afterFailed.failed.length ||
				afterFailed.entries.length !== 1 ||
				afterFailed.entries[0].id !== 'second' ||
				afterFailed.count !== 1 ||
				afterFailed.bytes !== outboxCharge(remaining[0])
			)
				throw new Error('Persistence outbox failed removal/accounting contract failed')
		}
		equal(await driver.read(scope, 'page'), undefined)
		await driver.write(scope, 'page', envelope)
		equal(await driver.read(scope, 'page'), envelope)
		equal(await driver.read(other, 'page'), undefined)
		// Drivers store opaque bytes; resource validation belongs to the sync client.
		await driver.write(scope, 'corrupt', '42')
		equal(await driver.read(scope, 'corrupt'), '42')
		await driver.remove(scope, 'corrupt')
		equal(await driver.read(scope, 'corrupt'), undefined)
		await driver.write(other, 'page', 'other')
		await driver.write(scope, 'page', 'replacement')
		equal(await driver.read(scope, 'page'), 'replacement')
		await driver.remove(scope, 'page')
		equal(await driver.read(scope, 'page'), undefined)
		await driver.write(scope, 'page', envelope)
		await driver.write(scope, 'another', 'second')
		await driver.purge(scope)
		equal(await driver.read(scope, 'page'), undefined)
		equal(await driver.read(scope, 'another'), undefined)
		equal(await driver.read(other, 'page'), 'other')
		const refusal = refusalIdentity(scope, 'example:read', { filter: 'active' })
		knownMarkers.add(refusal)
		const aliases = ['one', 'list', 'page', 'grid-head'].map((kind, i) =>
			JSON.stringify([
				1,
				scope,
				kind,
				'example:read',
				String(i),
				'order',
				'fingerprint',
				JSON.stringify({
					filter: 'active',
					paginationOpts: { cursor: String(i), numItems: i + 1 },
				}),
				true,
			]),
		)
		for (const key of aliases) await driver.write(scope, key, envelope)
		await driver.mark(scope, refusal)
		if (!(await driver.pending(scope)).includes(refusal))
			throw new Error('Persistence refusal marker contract failed')
		for (const key of aliases) {
			equal(await driver.read(scope, key), undefined)
			if ((await driver.write(scope, key, 'stale'))?.admitted)
				throw new Error('Persistence refusal admission contract failed')
			await driver.remove(scope, key)
		}
		if (!(await driver.pending(scope)).includes(refusal))
			throw new Error('Persistence refusal survives deletion contract failed')
		await driver.unmark(scope, refusal)
		await driver.write(scope, aliases[0]!, envelope)
		equal(await driver.read(scope, aliases[0]!), envelope)
		await driver.remove(scope, aliases[0]!)

		const policy = { now: 1, maxEntries: 1, maxBytes: 10, maxEntryBytes: 10, ttlMs: 10 }
		await driver.write(scope, 'old', 'old', policy)
		const admitted = await driver.write(scope, 'new', 'new', { ...policy, now: 2 })
		if (!admitted?.admitted || !admitted.evicted.includes('old'))
			throw new Error('Persistence admission contract failed')
		equal(await driver.read(scope, 'old'), undefined)
		if ((await driver.entries(scope)).length !== 1)
			throw new Error('Persistence metadata contract failed')
		equal(await driver.read(scope, 'new', { now: 5, ttlMs: 10 }), 'new')
		if ((await driver.entries(scope))[0]?.usedAt !== 5)
			throw new Error('Persistence LRU contract failed')
		await driver.mark(scope, 'new')
		const blockedWrite = await driver.write(scope, 'new', 'forbidden', policy)
		if (blockedWrite.admitted) throw new Error('Persistence marked admission contract failed')
		equal(await driver.read(scope, 'new'), 'new')
		equal(await driver.read(scope, 'new', { now: 6, ttlMs: 10 }), undefined)
		await driver.purge(scope)
		if (!(await driver.pending(scope)).includes('new'))
			throw new Error('Persistence marker contract failed')
		await driver.unmark(scope, 'new')
		await driver.mark(scope, null)
		await driver.write(scope, 'blocked', 'blocked', policy)
		equal(await driver.read(scope, 'blocked'), undefined)
		await driver.unmark(scope, null)
		await driver.mark(scope, 'one', 'one', 'two')
		const markers = await driver.pending(scope)
		if (markers.length !== 2 || !markers.includes('one') || !markers.includes('two'))
			throw new Error('Persistence grouped marker contract failed')
		await driver.unmark(scope, 'one')
		await driver.unmark(scope, 'two')
		await driver.write(scope, 'expired', 'old', { ...policy, now: 20 })
		equal(await driver.read(scope, 'expired', { now: 30, ttlMs: 10 }), undefined)
		if ((await driver.entries(scope)).length !== 0)
			throw new Error('Persistence expiry contract failed')
		const bytes = { ...policy, maxEntries: 10, maxBytes: 6, maxEntryBytes: 4 }
		const oversized = await driver.write(scope, 'huge', '12345', bytes)
		if (oversized.admitted) throw new Error('Persistence per-entry byte contract failed')
		equal(await driver.read(scope, 'huge'), undefined)
		await driver.write(scope, 'replace', '1234', bytes)
		if ((await driver.write(scope, 'replace', '12345', bytes)).admitted)
			throw new Error('Persistence oversized replacement contract failed')
		equal(await driver.read(scope, 'replace'), undefined)
		if ((await driver.entries(scope)).length !== 0)
			throw new Error('Persistence oversized metadata contract failed')
		await driver.write(scope, 'bytes-old', '1234', bytes)
		const byteEviction = await driver.write(scope, 'bytes-new', '5678', { ...bytes, now: 2 })
		if (!byteEviction.admitted || !byteEviction.evicted.includes('bytes-old'))
			throw new Error('Persistence aggregate byte contract failed')
		equal(await driver.read(scope, 'bytes-old'), undefined)
		equal(await driver.read(scope, 'bytes-new'), '5678')
		if ((await driver.entries(scope)).length !== 1)
			throw new Error('Persistence byte metadata contract failed')
		await driver.purge(scope)
		await driver.write(scope, 'clock', 'clock', { ...policy, now: 100 })
		await driver.read(scope, 'clock', { now: 90, ttlMs: 10 })
		if ((await driver.entries(scope))[0]?.usedAt !== 100)
			throw new Error('Persistence monotonic clock contract failed')
		await driver.write(scope, 'new-clock', 'row', { ...policy, maxEntries: 2, now: 80 })
		if ((await driver.entries(scope)).find((e) => e.key === 'new-clock')?.usedAt !== 100)
			throw new Error('Persistence monotonic admission contract failed')
		{
			const older = await driver.mark(scope, 'owned')
			await driver.mark(scope, 'owned')
			if (!older?.[0]) throw new Error('Persistence marker receipt contract failed')
			await driver.unmark(scope, 'owned', older[0].generation)
			if (!(await driver.pending(scope)).includes('owned'))
				throw new Error('Persistence marker ownership contract failed')
		}
	} catch (error) {
		original = error
		failed = true
	} finally {
		async function attempt(scope: string, operation: string, action: () => Promise<void>) {
			try {
				await action()
			} catch (error) {
				cleanup.failures.push({
					scope,
					operation,
					message: error instanceof Error ? error.message : String(error),
				})
			}
		}
		for (const target of cleanup.scopes) {
			const keys = new Set(target === scope ? knownMarkers : [])
			await attempt(target, 'pending', async () => {
				for (const marker of await driver.pending(target)) keys.add(marker)
			})
			for (const key of keys)
				await attempt(target, 'unmark:' + JSON.stringify(key), () => driver.unmark(target, key))
			if (driver.outbox)
				await attempt(target, 'outbox', async () => {
					await driver.outbox!(target, (state) => {
						state.entries = []
						state.failed = []
						state.held = false
					})
				})
			await attempt(target, 'purge', () => driver.purge(target))
		}
		cleanup.status = cleanup.failures.length ? 'failed' : 'passed'
		observe(cleanup)
	}
	// Preserve the original rejection object; structured reports retain every cleanup failure.
	if (failed) throw original
	if (cleanup.failures.length)
		throw new AggregateError(
			cleanup.failures.map((failure) => new Error(failure.operation + ': ' + failure.message)),
			cleanup.failures.map((failure) => failure.operation + ': ' + failure.message).join('; '),
		)
}

function equal(actual: string | undefined, expected: string | undefined) {
	if (actual !== expected) throw new Error('Persistence contract failed')
}
