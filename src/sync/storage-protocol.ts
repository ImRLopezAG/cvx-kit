import { PersistenceUnavailableError } from './unavailable'
import type { StorageErasureResult, SyncPersistence } from './persistence'

export const storageErased: StorageErasureResult = { code: 'STORAGE_ERASED', storageErased: true }
/** Never use this exception on reads or ordinary writes. Only explicit erasure callers opt in. */
export async function eraseOnProtocolMismatch<T>(
	adapter: Pick<SyncPersistence, 'eraseIncompatibleStorage'>,
	work: () => Promise<T>,
): Promise<T | StorageErasureResult> {
	try {
		return await work()
	} catch (cause) {
		if (cause instanceof PersistenceUnavailableError && cause.reason === 'unsupported') {
			if (adapter.eraseIncompatibleStorage) {
				const erased = await adapter.eraseIncompatibleStorage()
				if (erased) return erased
				throw Object.assign(
					new PersistenceUnavailableError(
						'versionchange',
						'Storage became compatible; reopen with a fresh adapter and retry scoped privacy cleanup',
					),
					{ storageCompatible: true, storageErased: false },
				)
			}
		}
		throw cause
	}
}

/** Schema metadata only; never interpret incompatible user records. Preserve host tables. */
export const kitSchemaRead = `SELECT json_group_array(json_object('name',name,'type',type)) AS objects
FROM (SELECT name,type FROM sqlite_master WHERE (name='cvx_sync' OR name GLOB 'cvx_sync_*')
AND type IN ('table','view') ORDER BY type DESC)`
export function dropKitSchema(objects: string): string {
	// SAFETY: SQLite's own catalog supplies the names/types, encoded by json_object above.
	return (JSON.parse(objects) as { name: string; type: 'table' | 'view' }[])
		.map(({ name, type }) => `DROP ${type.toUpperCase()} "${name.replaceAll('"', '""')}";`)
		.join('\n')
}

/** Increment for incompatible queue formats. Older readers must never interpret newer records. */
export const storageProtocol = 1
export const protocolDDL =
	'CREATE TABLE IF NOT EXISTS cvx_sync_protocol (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)'
export const protocolColumnsRead =
	"SELECT 1 FROM sqlite_master WHERE name='cvx_sync_protocol' AND type='table' AND (SELECT COUNT(*) FROM pragma_table_info('cvx_sync_protocol') WHERE name IN ('id','version'))=2"
export const incarnationRead = 'SELECT incarnation FROM cvx_sync_protocol WHERE id=1'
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

/** A lazy opener may reject ordinary access while retaining this privacy-only capability. */
export function eraseFrom(input: SyncPersistence | PromiseLike<SyncPersistence>) {
	return 'eraseIncompatibleStorage' in input && input.eraseIncompatibleStorage
		? input.eraseIncompatibleStorage()
		: Promise.resolve(input).then((value) => value.eraseIncompatibleStorage?.())
}
