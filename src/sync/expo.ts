import type { SQLiteDatabase } from 'expo-sqlite'
import { sqliteAdapter } from './sqlite'
/** Expo's documented transaction connection is used for every statement inside a transaction. */
export async function expoAdapter(database: SQLiteDatabase | Parameters<typeof sqliteAdapter>[0]) {
	return sqliteAdapter(database)
}
