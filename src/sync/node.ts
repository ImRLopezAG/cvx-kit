import {
	assertStorageProtocol,
	protocolDDL,
	protocolInit,
	protocolRead,
	protocolSQL,
	legacyOutboxTables,
	legacyOutboxBarrier,
} from './storage-protocol'
import {
	outboxDDL,
	outboxWhere,
	planOutbox,
	emptyOutboxMeta,
	putOutboxRecord,
	outboxRecordParams,
	putOutboxMeta,
	type OutboxRecord,
	type OutboxMeta,
} from './outbox-records'
import { refusalForStorage } from './refusal'
import { ScopeRetiredError } from './opened-scopes'
import { DatabaseSync } from 'node:sqlite'
import {
	admission,
	planScopeTransition,
	type MarkerVersion,
	type SnapshotEntry,
	type SyncPersistence,
} from './persistence'

/** File-backed snapshots for Node. The caller closes the driver after sync.close(). */
export function nodeAdapter(path: string): SyncPersistence & { close(): Promise<void> } {
	const database = new DatabaseSync(path)
	function assertProtocol() {
		const version = database.prepare(protocolRead).get()?.version
		// SAFETY: the INTEGER column is validated by strict equality inside assertStorageProtocol;
		// missing or malformed SQLite values cannot equal the supported numeric protocol.
		assertStorageProtocol(version as number | undefined)
	}
	try {
		database.exec('BEGIN IMMEDIATE')
		database.exec(protocolDDL)
		database.exec(protocolInit)
		assertProtocol()
		for (const table of legacyOutboxTables) {
			if (
				database.prepare('SELECT type FROM sqlite_master WHERE name=?').get(table)?.type === 'table'
			)
				database.exec(`ALTER TABLE ${table} RENAME TO ${protocolSQL(table)}`)
		}
		for (const sql of outboxDDL) database.exec(protocolSQL(sql))
		for (const table of legacyOutboxTables) database.exec(legacyOutboxBarrier(table))
		database.exec('COMMIT')
	} catch (error) {
		if (database.isTransaction) database.exec('ROLLBACK')
		database.close()
		throw error
	}
	database.exec(
		'CREATE TABLE IF NOT EXISTS cvx_sync (scope TEXT NOT NULL, key TEXT NOT NULL, snapshot TEXT NOT NULL, usedAt REAL NOT NULL DEFAULT 0, PRIMARY KEY (scope, key))',
	)
	if (
		!database
			.prepare('PRAGMA table_info(cvx_sync)')
			.all()
			.some((column) => column.name === 'usedAt')
	)
		database.exec('ALTER TABLE cvx_sync ADD COLUMN usedAt REAL NOT NULL DEFAULT 0')
	database.exec(
		'CREATE TABLE IF NOT EXISTS cvx_sync_pending (scope TEXT NOT NULL, identity TEXT NOT NULL, PRIMARY KEY(scope, identity))',
	)
	if (
		!database
			.prepare('PRAGMA table_info(cvx_sync_pending)')
			.all()
			.some((c) => c.name === 'generation')
	)
		database.exec("ALTER TABLE cvx_sync_pending ADD COLUMN generation TEXT NOT NULL DEFAULT ''")
	database.exec(
		'CREATE TABLE IF NOT EXISTS cvx_sync_clock (scope TEXT PRIMARY KEY, now REAL NOT NULL)',
	)
	function clock(scope: string, now: number) {
		const previous = database.prepare('SELECT now FROM cvx_sync_clock WHERE scope=?').get(scope)
		const current = Math.max(now, Number(previous?.now ?? now))
		database
			.prepare(
				'INSERT INTO cvx_sync_clock(scope,now) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET now=excluded.now',
			)
			.run(scope, current)
		return current
	}

	database.exec(
		'CREATE TABLE IF NOT EXISTS cvx_sync_opened (deployment TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(deployment,scope))',
	)
	database.exec(
		'CREATE TABLE IF NOT EXISTS cvx_sync_epochs (scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL)',
	)
	const read = database.prepare('SELECT snapshot, usedAt FROM cvx_sync WHERE scope = ? AND key = ?')
	const list = database.prepare(
		'SELECT key, length(CAST(snapshot AS BLOB)) AS bytes, usedAt FROM cvx_sync WHERE scope = ?',
	)
	const write = database.prepare(
		'INSERT INTO cvx_sync (scope,key,snapshot,usedAt) VALUES (?,?,?,?) ON CONFLICT(scope,key) DO UPDATE SET snapshot=excluded.snapshot, usedAt=excluded.usedAt',
	)
	const remove = database.prepare('DELETE FROM cvx_sync WHERE scope = ? AND key = ?')
	const purge = database.prepare('DELETE FROM cvx_sync WHERE scope = ?')
	const marked = database.prepare(
		'SELECT identity FROM cvx_sync_pending WHERE scope = ? AND identity IN (?, ?, ?)',
	)
	function entries(scope: string): SnapshotEntry[] {
		// SAFETY: these columns are TEXT, integer byte length and a numeric timestamp.
		return list.all(scope) as SnapshotEntry[]
	}
	function makeAdapter(bound?: {
		scope: string
		epoch: number
	}): SyncPersistence & { close(): Promise<void> } {
		function assertEpoch(scope: string) {
			assertProtocol()
			if (
				bound &&
				(scope !== bound.scope ||
					Number(
						database.prepare('SELECT epoch FROM cvx_sync_epochs WHERE scope=?').get(scope)?.epoch ??
							0,
					) !== bound.epoch)
			)
				throw new ScopeRetiredError()
		}
		function mutate(scope: string, work: () => void) {
			if (!bound) return work()
			database.exec('BEGIN IMMEDIATE')
			try {
				assertEpoch(scope)
				work()
				database.exec('COMMIT')
			} catch (error) {
				database.exec('ROLLBACK')
				throw error
			}
		}
		return {
			withScopeEpoch: (scope, epoch) => makeAdapter({ scope, epoch }),
			durability: path === ':memory:' ? 'memory' : 'persistent',
			scopeRegistry: {
				async transition(scope, kind, expectedEpoch) {
					database.exec('BEGIN IMMEDIATE')
					try {
						assertProtocol()
						const epoch = Number(
							database.prepare('SELECT epoch FROM cvx_sync_epochs WHERE scope=?').get(scope)
								?.epoch ?? 0,
						)
						if (expectedEpoch !== undefined && epoch !== expectedEpoch) {
							database.exec('COMMIT')
							return
						}
						const row = database
							.prepare(protocolSQL('SELECT state FROM cvx_sync_queue_meta WHERE scope=?'))
							.get(scope)
						const meta: OutboxMeta = row ? JSON.parse(String(row.state)) : emptyOutboxMeta()
						const marked = !!database
							.prepare('SELECT identity FROM cvx_sync_pending WHERE scope=? AND identity=?')
							.get(scope, 'null')
						const plan = planScopeTransition(epoch, kind, marked, meta)
						if (plan.purge) {
							purge.run(scope)
							database.prepare(protocolSQL('DELETE FROM cvx_sync_writes WHERE scope=?')).run(scope)
							database.prepare(protocolSQL(putOutboxMeta)).run(scope, JSON.stringify(meta))
							if (kind === 'retire')
								database
									.prepare(
										'INSERT INTO cvx_sync_pending(scope,identity,generation) VALUES(?,?,?) ON CONFLICT(scope,identity) DO UPDATE SET generation=excluded.generation',
									)
									.run(scope, 'null', crypto.randomUUID())
							else
								database
									.prepare('DELETE FROM cvx_sync_pending WHERE scope=? AND identity=?')
									.run(scope, 'null')
						}
						database
							.prepare(
								'INSERT INTO cvx_sync_epochs(scope,epoch) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET epoch=excluded.epoch',
							)
							.run(scope, plan.epoch)
						database.exec('COMMIT')
						return { epoch: plan.epoch, retirementEpoch: plan.retirementEpoch }
					} catch (error) {
						database.exec('ROLLBACK')
						throw error
					}
				},
				async epoch(scope) {
					return Number(
						database.prepare('SELECT epoch FROM cvx_sync_epochs WHERE scope=?').get(scope)?.epoch ??
							0,
					)
				},
				async advanceEpoch(scope) {
					return Number(
						database
							.prepare(
								'INSERT INTO cvx_sync_epochs(scope,epoch) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1 RETURNING epoch',
							)
							.get(scope)!.epoch,
					)
				},
				async register(deployment, scope) {
					database
						.prepare('INSERT OR IGNORE INTO cvx_sync_opened(deployment,scope) VALUES(?,?)')
						.run(deployment, scope)
				},
				async list(deployment) {
					return database
						.prepare('SELECT scope FROM cvx_sync_opened WHERE deployment=?')
						.all(deployment)
						.map((row) => String(row.scope))
				},
			},
			async outbox(scope, change, select) {
				database.exec('BEGIN IMMEDIATE')
				try {
					assertEpoch(scope)
					const row = database
						.prepare(protocolSQL('SELECT state FROM cvx_sync_queue_meta WHERE scope=?'))
						.get(scope)
					const meta: OutboxMeta = row ? JSON.parse(String(row.state)) : emptyOutboxMeta()
					const where = outboxWhere(select)
					const rows = database
						.prepare(
							protocolSQL('SELECT record FROM cvx_sync_writes WHERE scope=?') +
								protocolSQL(where.sql) +
								' ORDER BY sequence',
						)
						.all(scope, ...(select?.head ? [scope] : []), ...where.params)
					// SAFETY: the private record column is written only with OutboxRecord envelopes.
					const records = rows.map((row) => JSON.parse(String(row.record)) as OutboxRecord)
					const plan = planOutbox(meta, records, change)
					for (const id of plan.removed)
						database
							.prepare(protocolSQL('DELETE FROM cvx_sync_writes WHERE scope=? AND id=?'))
							.run(scope, id)
					for (const record of plan.writes)
						database.prepare(protocolSQL(putOutboxRecord)).run(...outboxRecordParams(scope, record))
					database.prepare(protocolSQL(putOutboxMeta)).run(scope, JSON.stringify(plan.meta))
					database.exec('COMMIT')
					return plan.result
				} catch (error) {
					database.exec('ROLLBACK')
					throw error
				}
			},
			async read(scope, key, policy) {
				if (policy || bound) database.exec('BEGIN IMMEDIATE')
				try {
					assertEpoch(scope)
					if (policy) policy = { ...policy, now: clock(scope, policy.now) }
					let row = read.get(scope, key)
					const refusal = refusalForStorage(key)
					if (
						refusal &&
						database
							.prepare('SELECT identity FROM cvx_sync_pending WHERE scope = ? AND identity = ?')
							.get(scope, JSON.stringify(refusal))
					)
						row = undefined
					if (policy && row) {
						if (
							marked.all(
								scope,
								JSON.stringify(null),
								JSON.stringify(key),
								JSON.stringify(refusalForStorage(key) ?? key),
							).length
						)
							row = undefined
						else if (policy.now - Number(row.usedAt) >= policy.ttlMs) {
							remove.run(scope, key)
							row = undefined
						} else
							database
								.prepare('UPDATE cvx_sync SET usedAt = ? WHERE scope = ? AND key = ?')
								.run(policy.now, scope, key)
					}
					if (policy || bound) database.exec('COMMIT')
					// SAFETY: snapshot is a non-null TEXT column.
					return row?.snapshot as string | undefined
				} catch (error) {
					if (policy || bound) database.exec('ROLLBACK')
					throw error
				}
			},
			async write(scope, key, snapshot, policy) {
				database.exec('BEGIN IMMEDIATE')
				try {
					assertEpoch(scope)
					if (
						marked.all(
							scope,
							JSON.stringify(null),
							JSON.stringify(key),
							JSON.stringify(refusalForStorage(key) ?? key),
						).length
					) {
						database.exec('COMMIT')
						return { admitted: false, evicted: [] }
					}
					if (policy) policy = { ...policy, now: clock(scope, policy.now) }
					const plan = admission(
						entries(scope),
						key,
						new TextEncoder().encode(snapshot).byteLength,
						policy,
					)
					for (const victim of plan.evicted) remove.run(scope, victim)
					if (plan.admitted) write.run(scope, key, snapshot, policy?.now ?? Date.now())
					database.exec('COMMIT')
					return plan
				} catch (error) {
					database.exec('ROLLBACK')
					throw error
				}
			},
			async remove(scope, key) {
				mutate(scope, () => {
					remove.run(scope, key)
				})
			},
			async purge(scope) {
				mutate(scope, () => {
					purge.run(scope)
				})
			},
			async entries(scope) {
				assertEpoch(scope)
				return entries(scope)
			},

			async mark(scope, ...keys) {
				database.exec('BEGIN IMMEDIATE')
				try {
					assertEpoch(scope)
					const mark = database.prepare(
						'INSERT INTO cvx_sync_pending (scope,identity,generation) VALUES (?,?,?) ON CONFLICT(scope,identity) DO UPDATE SET generation=excluded.generation',
					)
					const receipt = Array.from(new Set(keys), (key) => ({
						key,
						generation: crypto.randomUUID(),
					}))
					for (const { key, generation } of receipt)
						mark.run(scope, JSON.stringify(key), generation)
					database.exec('COMMIT')
					return receipt
				} catch (error) {
					database.exec('ROLLBACK')
					throw error
				}
			},
			async pending(scope) {
				assertEpoch(scope)
				return database
					.prepare('SELECT identity FROM cvx_sync_pending WHERE scope = ?')
					.all(scope)
					.map((row) => {
						// SAFETY: identities are JSON-encoded string or null values written by mark.
						return JSON.parse(row.identity as string) as string | null
					})
			},
			async markerVersions(scope) {
				assertEpoch(scope)
				// SAFETY: the private marker table contains JSON string/null identities and generated text tokens.
				return database
					.prepare('SELECT identity,generation FROM cvx_sync_pending WHERE scope=?')
					.all(scope)
					.map((row) => ({
						key: JSON.parse(String(row.identity)),
						generation: String(row.generation),
					})) as MarkerVersion[]
			},
			async unmark(scope, key, expected) {
				if (expected !== undefined || bound) {
					database.exec('BEGIN IMMEDIATE')
					try {
						assertEpoch(scope)
						const row = database
							.prepare('SELECT generation FROM cvx_sync_pending WHERE scope=? AND identity=?')
							.get(scope, JSON.stringify(key))
						if (expected !== undefined && (row?.generation ?? null) !== expected) {
							database.exec('COMMIT')
							return
						}
						database
							.prepare('DELETE FROM cvx_sync_pending WHERE scope=? AND identity=?')
							.run(scope, JSON.stringify(key))
						database.exec('COMMIT')
						return
					} catch (error) {
						database.exec('ROLLBACK')
						throw error
					}
				}

				database
					.prepare('DELETE FROM cvx_sync_pending WHERE scope = ? AND identity = ?')
					.run(scope, JSON.stringify(key))
			},
			async close() {
				database.close()
			},
		}
	}
	return makeAdapter()
}
