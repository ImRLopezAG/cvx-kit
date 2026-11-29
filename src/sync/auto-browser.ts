import { createBrowserPersistence } from './browser'
import {
	persistenceFallback,
	rejectUnsupportedDatabase,
	type AutoPersistenceOptions,
	type SelectedPersistence,
} from './auto-options'
export type { AutoPersistenceOptions, SelectedPersistence } from './auto-options'
export { PersistenceUnavailableError } from './unavailable'
/** Browser export condition. IndexedDB only; memory fallback is explicit. */
export async function createPersistence(
	options: AutoPersistenceOptions = {},
): Promise<SelectedPersistence> {
	rejectUnsupportedDatabase(options)
	try {
		return { ...(await createBrowserPersistence({ name: options.name })), backend: 'indexeddb' }
	} catch (error) {
		return persistenceFallback(options, error)
	}
}
