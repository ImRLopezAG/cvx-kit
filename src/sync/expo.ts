import type { SQLiteDatabase } from 'expo-sqlite'
import { sqliteAdapter } from './sqlite'
import { processSessions } from './liveness'
const openSession = processSessions('expo-single-app')
/** Expo's documented transaction connection is used for every statement inside a transaction. */
export async function expoAdapter(
	database: SQLiteDatabase | Parameters<typeof sqliteAdapter>[0],
) {
	return { ...(await sqliteAdapter(database)), openSession }
}
