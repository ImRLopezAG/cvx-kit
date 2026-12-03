import { type SyncOutboxState, type SyncQueuedWrite, type SyncFailedWrite } from './outbox-state'
/** Omitted selection enumerates the scope. A selection touches only the requested records. */
export type OutboxSelection = {
	head?: boolean
	/** Include retained outcome envelopes for their independent retention budget. */
	outcomes?: boolean
	/** Include every terminal failure, without enumerating pending records. */
	failed?: boolean
	ids?: readonly string[]
	clientKeys?: readonly string[]
	dependsOn?: string
}
export type OutboxMeta = {
	held: boolean
	holdCause?: SyncOutboxState['holdCause']
	next: number
	count: number
	bytes: number
	engine?: { clientId: string; next: number }
}
export type OutboxRecord = {
	sequence: number
	kind: 'pending' | 'confirming' | 'failed'
	value: SyncQueuedWrite | SyncFailedWrite
	bytes: number
}
export const emptyOutboxMeta = (): OutboxMeta => ({ held: false, next: 0, count: 0, bytes: 0 })
export function outboxCharge(value: SyncQueuedWrite | SyncFailedWrite): number {
	const encodedBytes = (json: string) => new TextEncoder().encode(json).byteLength
	const actual = encodedBytes(JSON.stringify(value))
	if (!('fingerprint' in value)) return actual
	// Charge the admitted payload once. Protocol metadata and the rewritten copy consume
	// this reservation instead of increasing a queue that was admitted at its byte cap.
	const admitted: SyncQueuedWrite = {
		id: value.id,
		name: value.name,
		args: value.originalArgs ?? value.args,
		fingerprint: value.fingerprint,
		createdAt: value.createdAt,
	}
	if (value.clientKey !== undefined) admitted.clientKey = value.clientKey
	return Math.max(
		actual,
		encodedBytes(JSON.stringify(admitted)) +
			encodedBytes(JSON.stringify({ originalArgs: admitted.args })) +
			2048,
	)
}
/** Callback exceptions escape before any writes, keeping admission/rejection atomic. */
export function planOutbox<T>(
	meta: OutboxMeta,
	before: OutboxRecord[],
	change: (state: SyncOutboxState) => T,
) {
	const state: SyncOutboxState = {
		held: meta.held,
		holdCause: meta.holdCause,
		engine: meta.engine && { ...meta.engine },
		entries: [],
		failed: [],
		count: meta.count,
		bytes: meta.bytes,
	}
	for (const record of before) {
		if (record.kind !== 'failed') {
			// SAFETY: kind is the private stored discriminant for pending/confirming and failed payloads.
			state.entries.push(structuredClone(record.value as SyncQueuedWrite))
		} else {
			// SAFETY: the failed discriminant selects SyncFailedWrite.
			state.failed.push(structuredClone(record.value as SyncFailedWrite))
		}
	}
	const result = structuredClone(change(state))
	const previous = new Map(before.map((r) => [r.value.id, r]))
	const writes: OutboxRecord[] = [],
		removed: string[] = []
	for (const [kind, values] of [
		['pending', state.entries],
		['failed', state.failed],
	] as const)
		for (const value of values) {
			const old = previous.get(value.id)
			previous.delete(value.id)
			const record: OutboxRecord = {
				sequence: old?.sequence ?? meta.next++,
				kind:
					kind === 'pending' &&
					(value.settled !== undefined || ('result' in value && value.result !== undefined))
						? 'confirming'
						: kind,
				value,
				bytes: outboxCharge(value),
			}
			if (!old) {
				meta.count++
				meta.bytes += record.bytes
				writes.push(record)
			} else if (old.kind !== record.kind || JSON.stringify(old.value) !== JSON.stringify(value)) {
				meta.bytes += record.bytes - old.bytes
				writes.push(record)
			}
		}
	for (const old of previous.values()) {
		removed.push(old.value.id)
		meta.count--
		meta.bytes -= old.bytes
	}
	meta.held = state.held
	meta.holdCause = state.holdCause
	meta.engine = state.engine
	return { result, meta, writes, removed }
}
/** Indexed point/head/dependency selection shared by both SQLite adapters. */
type OutboxPredicate = { sql: string; params: string[] }
export function outboxWhere(select?: OutboxSelection): OutboxPredicate {
	if (!select) return { sql: '', params: [] }
	const clauses: string[] = [],
		params: string[] = []
	if (select.failed) clauses.push("kind='failed'")
	if (select.outcomes) clauses.push("kind='confirming'")
	if (select.head)
		clauses.push(
			"id=(SELECT id FROM cvx_sync_writes WHERE scope=? AND kind='pending' ORDER BY sequence LIMIT 1)",
		)
	// The scope parameter for the head subquery is bound by the driver before these parameters.
	for (const id of select.ids ?? []) {
		clauses.push('id=?')
		params.push(id)
	}
	for (const key of select.clientKeys ?? []) {
		clauses.push('clientKey=?')
		params.push(key)
	}
	if (select.dependsOn !== undefined) {
		clauses.push('dependsOn=?')
		params.push(select.dependsOn)
	}
	return { sql: ' AND (' + (clauses.join(' OR ') || '0') + ')', params }
}
export const outboxDDL = [
	'CREATE TABLE IF NOT EXISTS cvx_sync_queue_meta (scope TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL)',
	'CREATE TABLE IF NOT EXISTS cvx_sync_writes (scope TEXT NOT NULL,id TEXT NOT NULL,sequence INTEGER NOT NULL,kind TEXT NOT NULL,clientKey TEXT,dependsOn TEXT,record TEXT NOT NULL,PRIMARY KEY(scope,id))',
	'CREATE INDEX IF NOT EXISTS cvx_sync_write_head ON cvx_sync_writes(scope,kind,sequence)',
	'CREATE INDEX IF NOT EXISTS cvx_sync_write_client ON cvx_sync_writes(scope,clientKey)',
	'CREATE INDEX IF NOT EXISTS cvx_sync_write_dependency ON cvx_sync_writes(scope,dependsOn)',
]
export const putOutboxRecord =
	'INSERT INTO cvx_sync_writes(scope,id,sequence,kind,clientKey,dependsOn,record) VALUES(?,?,?,?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET kind=excluded.kind,clientKey=excluded.clientKey,dependsOn=excluded.dependsOn,record=excluded.record'
export function outboxRecordParams(scope: string, r: OutboxRecord): (string | number | null)[] {
	return [
		scope,
		r.value.id,
		r.sequence,
		r.kind,
		'clientKey' in r.value ? (r.value.clientKey ?? null) : null,
		'dependsOn' in r.value ? (r.value.dependsOn ?? null) : null,
		JSON.stringify(r),
	]
}
export const putOutboxMeta =
	'INSERT INTO cvx_sync_queue_meta(scope,state) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET state=excluded.state'
/** Memory indexes mirror the persistent driver indexes; point steps never enumerate the map. */
export class MemoryOutbox {
	meta = emptyOutboxMeta()
	private records = new Map<string, OutboxRecord>()
	private pending = new Map<string, OutboxRecord>()
	private failed = new Map<string, OutboxRecord>()
	private confirming = new Map<string, OutboxRecord>()
	private clients = new Map<string, string>()
	private dependencies = new Map<string, Set<string>>()
	run<T>(select: OutboxSelection | undefined, change: (state: SyncOutboxState) => T): T {
		const selected = new Map<string, OutboxRecord>()
		const add = (id: string | undefined) => {
			const r = id === undefined ? undefined : this.records.get(id)
			if (r) selected.set(r.value.id, r)
		}
		if (!select) for (const r of this.records.values()) selected.set(r.value.id, r)
		else {
			if (select.head) add(this.pending.keys().next().value)
			if (select.failed) for (const id of this.failed.keys()) add(id)
			if (select.outcomes) for (const id of this.confirming.keys()) add(id)
			for (const id of select.ids ?? []) add(id)
			for (const key of select.clientKeys ?? []) add(this.clients.get(key))
			if (select.dependsOn !== undefined)
				for (const id of this.dependencies.get(select.dependsOn) ?? []) add(id)
		}
		const plan = planOutbox(
			{ ...this.meta },
			[...selected.values()].sort((a, b) => a.sequence - b.sequence),
			change,
		)
		const erase = (id: string) => {
			const r = this.records.get(id)
			if (!r) return
			this.records.delete(id)
			this.pending.delete(id)
			this.failed.delete(id)
			this.confirming.delete(id)
			if ('clientKey' in r.value && r.value.clientKey) this.clients.delete(r.value.clientKey)
			if ('dependsOn' in r.value && r.value.dependsOn) {
				const set = this.dependencies.get(r.value.dependsOn)
				set?.delete(id)
				if (!set?.size) this.dependencies.delete(r.value.dependsOn)
			}
		}
		for (const id of plan.removed) erase(id)
		for (const source of plan.writes) {
			const r = structuredClone(source),
				id = r.value.id,
				wasPending = this.pending.has(id)
			// Updating an existing record retains its insertion position in the ordered pending map.
			const old = this.records.get(id)
			if (old && 'clientKey' in old.value && old.value.clientKey)
				this.clients.delete(old.value.clientKey)
			if (old && 'dependsOn' in old.value && old.value.dependsOn)
				this.dependencies.get(old.value.dependsOn)?.delete(id)
			this.records.set(id, r)
			if (r.kind === 'pending') this.pending.set(id, r)
			else if (wasPending) this.pending.delete(id)
			if (r.kind === 'confirming') this.confirming.set(id, r)
			else this.confirming.delete(id)
			if (r.kind === 'failed') this.failed.set(id, r)
			else this.failed.delete(id)
			if ('clientKey' in r.value && r.value.clientKey) this.clients.set(r.value.clientKey, id)
			if ('dependsOn' in r.value && r.value.dependsOn) {
				let set = this.dependencies.get(r.value.dependsOn)
				if (!set) this.dependencies.set(r.value.dependsOn, (set = new Set()))
				set.add(id)
			}
		}
		this.meta = plan.meta
		return plan.result
	}
}
