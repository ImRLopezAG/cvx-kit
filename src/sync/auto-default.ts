import {
	persistenceFallback,
	rejectUnsupportedDatabase,
	type AutoPersistenceOptions,
	type SelectedPersistence,
} from './auto-options'
import { PersistenceUnavailableError } from './unavailable'
export type { AutoPersistenceOptions, SelectedPersistence } from './auto-options'
export { PersistenceUnavailableError } from './unavailable'
/** Unknown runtimes require an injected driver or explicit memory fallback. */
export async function createPersistence(
	options: AutoPersistenceOptions = {},
): Promise<SelectedPersistence> {
	rejectUnsupportedDatabase(options)
	return persistenceFallback(
		options,
		new PersistenceUnavailableError(
			'unsupported',
			'No persistent driver is selected for this platform',
		),
	)
}
