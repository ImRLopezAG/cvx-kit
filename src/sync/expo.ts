import type { SQLiteDatabase } from 'expo-sqlite'
import { createSQLitePersistence } from './sqlite'
/** Expo's documented transaction connection is used for every statement inside a transaction. */
export function createExpoSQLitePersistence(
	database: SQLiteDatabase | Parameters<typeof createSQLitePersistence>[0],
) {
	return createSQLitePersistence(database)
}
