import { DatabaseSync } from 'node:sqlite'
import type { SQLiteHandle, SQLiteTransaction } from '../../src/sync/sqlite'
/** Exact async Expo API surface used by the driver, executed with real SQLite. */
export function sqliteShim(path = ':memory:'): SQLiteHandle & { closeAsync(): Promise<void> } {
	const db = new DatabaseSync(path)
	let queue = Promise.resolve()
	const tx: SQLiteTransaction = {
		async execAsync(sql) {
			db.exec(sql)
		},
		async runAsync(sql, ...params) {
			db.prepare(sql).run(...params)
		},
		async getFirstAsync<T>(sql: string, ...params: (string | number | null)[]) {
			// SAFETY: SQLite projects the row type selected by the driver query.
			return (db.prepare(sql).get(...params) as T | undefined) ?? null
		},
	}
	return {
		...tx,
		async withExclusiveTransactionAsync(work) {
			const next = queue.then(async () => {
				db.exec('BEGIN IMMEDIATE')
				try {
					await work(tx)
					db.exec('COMMIT')
				} catch (error) {
					db.exec('ROLLBACK')
					throw error
				}
			})
			queue = next.catch(() => {})
			return next
		},
		async closeAsync() {
			await queue
			db.close()
		},
	}
}
