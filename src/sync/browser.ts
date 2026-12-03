import type { openIndexedDbAdapter } from './browser-engine'
import type { SyncInvalidationChannel } from './channel'

export { PersistenceUnavailableError, StorageErasurePendingError } from './unavailable'
export { createBrowserInvalidationChannel } from './browser-channel'
export type BrowserPersistenceOptions = {
	name?: string
	indexedDB?: IDBFactory
	channel?: SyncInvalidationChannel
	openTimeoutMs?: number
	/** Deadline for each transaction, including waiting for another connection. Default 5 s. */
	operationTimeoutMs?: number
}

/** IndexedDB snapshots. Client calls start opening storage alongside the sync engine. */
export function indexedDbAdapter(options: BrowserPersistenceOptions = {}): ReturnType<
	typeof openIndexedDbAdapter
> & {
	eraseIncompatibleStorage: () => ReturnType<typeof eraseIndexedDbStorage>
} {
	let pending: ReturnType<typeof openIndexedDbAdapter> | undefined
	const start = () => {
		if (!pending) {
			pending = import('./browser-engine').then((engine) => engine.openIndexedDbAdapter(options))
			// Opening starts before consumption in browsers; preserve the rejection for the caller.
			void pending.catch(() => {})
		}
		return pending
	}
	// Server rendering may declare an adapter without accessing host storage.
	if (globalThis.window) start()
	return {
		eraseIncompatibleStorage: () => eraseIndexedDbStorage(options),
		// oxlint-disable-next-line unicorn/no-thenable -- Preserve synchronous declarations and Promise-compatible consumption on the server.
		then: (resolve, reject) => start().then(resolve, reject),
		catch: (reject) => start().catch(reject),
		finally: (done) => start().finally(done),
		[Symbol.toStringTag]: 'Promise',
	}
}

export async function eraseIndexedDbStorage(options: BrowserPersistenceOptions = {}) {
	return (await import('./browser-engine')).eraseIndexedDbStorage(options)
}
