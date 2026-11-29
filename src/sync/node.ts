import { DatabaseSync } from 'node:sqlite'
import type { SyncPersistence } from './persistence'

/** File-backed snapshots for Node. The caller closes the driver after sync.close(). */
export function createNodeSQLitePersistence(
	path: string,
): SyncPersistence & { close(): Promise<void> } {
	const database = new DatabaseSync(path)
	database.exec(
		'CREATE TABLE IF NOT EXISTS cvx_sync (scope TEXT NOT NULL, key TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (scope, key))',
	)
	const read = database.prepare('SELECT snapshot FROM cvx_sync WHERE scope = ? AND key = ?')
	const write = database.prepare(
		'INSERT INTO cvx_sync (scope,key,snapshot) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET snapshot=excluded.snapshot',
	)
	const remove = database.prepare('DELETE FROM cvx_sync WHERE scope = ? AND key = ?')
	const purge = database.prepare('DELETE FROM cvx_sync WHERE scope = ?')
	return {
		async read(scope, key) {
			const row = read.get(scope, key)
			// SAFETY: the table has a non-null TEXT snapshot column written only as strings.
			return row?.snapshot as string | undefined
		},
		async write(scope, key, snapshot) {
			write.run(scope, key, snapshot)
		},
		async remove(scope, key) {
			remove.run(scope, key)
		},
		async purge(scope) {
			purge.run(scope)
		},
		async close() {
			database.close()
		},
	}
}
