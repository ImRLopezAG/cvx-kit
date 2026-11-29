import type { SyncPersistence } from './persistence'
import { createMemoryPersistence } from './persistence'
import type { SQLiteHandle } from './sqlite'
import { PersistenceUnavailableError } from './unavailable'
export type AutoPersistenceOptions = {
	name?: string
	path?: string
	database?: SQLiteHandle
	fallback?: 'memory' | 'error'
}
export type SelectedPersistence = SyncPersistence & {
	backend: 'indexeddb' | 'node-sqlite' | 'expo-sqlite' | 'sqlite' | 'memory'
	unavailable?: PersistenceUnavailableError
	close?(): Promise<void>
}
/** Only selection/open failure can explicitly choose memory. Runtime failures never switch stores. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Normalize errors raised while opening an optional platform store.
export function persistenceFallback(
	options: AutoPersistenceOptions,
	cause: unknown,
): SelectedPersistence {
	const error =
		cause instanceof PersistenceUnavailableError
			? cause
			: new PersistenceUnavailableError('unavailable', 'Persistent storage could not open', {
					cause,
				})
	if (options.fallback !== 'memory') throw error
	return { ...createMemoryPersistence(), backend: 'memory', unavailable: error }
}

/** Unsupported conditions must reject a supplied handle before considering fallback. */
export function rejectUnsupportedDatabase(options: AutoPersistenceOptions) {
	if (options.database !== undefined)
		throw new PersistenceUnavailableError(
			'unsupported',
			'This platform entry cannot use the supplied database; use cvx-kit/sync/sqlite explicitly',
		)
}
