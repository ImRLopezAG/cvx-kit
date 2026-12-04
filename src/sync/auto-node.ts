import {
	persistenceFallback,
	rejectUnsupportedDatabase,
	type AutoPersistenceOptions,
	type SelectedPersistence,
} from './auto-options'
export type { AutoPersistenceOptions, SelectedPersistence } from './auto-options'
export { PersistenceUnavailableError } from './unavailable'
/** Node export condition. File-backed SQLite, without browser or mobile runtime code. */
export async function autoAdapter(
	options: AutoPersistenceOptions = {},
): Promise<SelectedPersistence> {
	rejectUnsupportedDatabase(options)
	try {
		const { nodeAdapter } = await import('./node')
		return {
			...nodeAdapter(options.path ?? options.name ?? 'cvx-kit-sync.sqlite'),
			backend: 'node-sqlite',
		}
	} catch (error) {
		return persistenceFallback(options, error)
	}
}
