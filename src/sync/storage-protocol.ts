import { PersistenceUnavailableError } from './unavailable'

/** Increment for incompatible queue formats. Older readers must never interpret newer records. */
export const storageProtocol = 1
export const protocolDDL =
	'CREATE TABLE IF NOT EXISTS cvx_sync_protocol (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)'
export const protocolRead = 'SELECT version FROM cvx_sync_protocol WHERE id=1'
export const protocolInit = 'INSERT OR IGNORE INTO cvx_sync_protocol(id,version) VALUES(1,1)'
/** Map only SQL identifiers in our static statements, never values or host SQL. */
export function protocolSQL(sql: string): string {
	return sql.replace(/\bcvx_sync_(writes|queue_meta)\b/g, '$&_v1')
}
export const legacyOutboxTables = ['cvx_sync_queue_meta', 'cvx_sync_writes'] as const
/** Legacy SELECTs lack their required columns; legacy mutations cannot write a view.
 * Keep these names occupied so an old opener cannot recreate writable queue tables. */
export function legacyOutboxBarrier(table: (typeof legacyOutboxTables)[number]): string {
	return `CREATE VIEW IF NOT EXISTS ${table} AS SELECT 1 AS incompatible_storage_protocol WHERE 0`
}
export function assertStorageProtocol(version: number | undefined) {
	if (version !== storageProtocol)
		throw new PersistenceUnavailableError(
			'unsupported',
			'Sync storage protocol is incompatible; reload with the current version',
		)
}
