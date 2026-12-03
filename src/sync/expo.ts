import type { SQLiteDatabase } from 'expo-sqlite'
import { sqliteAdapter, eraseSQLiteStorage as eraseStorage } from './sqlite'
/** Expo's documented transaction connection is used for every statement inside a transaction. */
export function expoAdapter(database: SQLiteDatabase | Parameters<typeof sqliteAdapter>[0]) {
	return sqliteAdapter(database)
}

export function eraseSQLiteStorage(database: Parameters<typeof sqliteAdapter>[0]) {
	return eraseStorage(database)
}
