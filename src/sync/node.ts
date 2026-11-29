import { refusalForStorage } from './refusal'
import { DatabaseSync } from 'node:sqlite'
import { admission, type SnapshotEntry, type SyncPersistence } from './persistence'

/** File-backed snapshots for Node. The caller closes the driver after sync.close(). */
export function createNodeSQLitePersistence(
	path: string,
): SyncPersistence & { close(): Promise<void> } {
	const database = new DatabaseSync(path)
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
	return {
		async read(scope, key, policy) {
			if (policy) database.exec('BEGIN IMMEDIATE')
			try {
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
				if (policy) database.exec('COMMIT')
				// SAFETY: snapshot is a non-null TEXT column.
				return row?.snapshot as string | undefined
			} catch (error) {
				if (policy) database.exec('ROLLBACK')
				throw error
			}
		},
		async write(scope, key, snapshot, policy) {
			database.exec('BEGIN IMMEDIATE')
			try {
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
			remove.run(scope, key)
		},
		async purge(scope) {
			purge.run(scope)
		},
		async entries(scope) {
			return entries(scope)
		},

		async mark(scope, ...keys) {
			database.exec('BEGIN IMMEDIATE')
			try {
				const mark = database.prepare(
					'INSERT OR IGNORE INTO cvx_sync_pending (scope,identity) VALUES (?,?)',
				)
				for (const key of keys) mark.run(scope, JSON.stringify(key))
				database.exec('COMMIT')
			} catch (error) {
				database.exec('ROLLBACK')
				throw error
			}
		},
		async pending(scope) {
			return database
				.prepare('SELECT identity FROM cvx_sync_pending WHERE scope = ?')
				.all(scope)
				.map((row) => {
					// SAFETY: identities are JSON-encoded string or null values written by mark.
					return JSON.parse(row.identity as string) as string | null
				})
		},
		async unmark(scope, key) {
			database
				.prepare('DELETE FROM cvx_sync_pending WHERE scope = ? AND identity = ?')
				.run(scope, JSON.stringify(key))
		},
		async close() {
			database.close()
		},
	}
}
