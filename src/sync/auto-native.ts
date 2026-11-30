import { sqliteAdapter } from './sqlite'
import { PersistenceUnavailableError } from './unavailable'
import {
	persistenceFallback,
	type AutoPersistenceOptions,
	type SelectedPersistence,
} from './auto-options'
export type { AutoPersistenceOptions, SelectedPersistence } from './auto-options'
export { PersistenceUnavailableError } from './unavailable'
/** React Native export condition. A host handle avoids loading the optional Expo peer. */
export async function autoAdapter(
	options: AutoPersistenceOptions = {},
): Promise<SelectedPersistence> {
	try {
		if (options.database)
			return { ...(await sqliteAdapter(options.database)), backend: 'sqlite' }
		const { openDatabaseAsync } = await import('expo-sqlite')
		const database = await openDatabaseAsync(options.name ?? 'cvx-kit-sync.sqlite')
		try {
			return {
				...(await sqliteAdapter(database)),
				backend: 'expo-sqlite',
				close: () => database.closeAsync(),
			}
		} catch (error) {
			await database.closeAsync()
			throw error
		}
	} catch (error) {
		if (options.database)
			throw new PersistenceUnavailableError(
				'unavailable',
				'The host database could not be used; unlock or repair it',
				{ cause: error },
			)
		return persistenceFallback(options, error)
	}
}
