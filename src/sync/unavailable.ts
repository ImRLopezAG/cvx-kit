export type PersistenceUnavailableReason =
	| 'timeout'
	| 'unsupported'
	| 'unavailable'
	| 'blocked'
	| 'versionchange'
	| 'closed'
	| 'quota'
	| 'deleted'
export class PersistenceUnavailableError extends Error {
	readonly code = 'STORAGE_UNAVAILABLE'
	constructor(
		public readonly reason: PersistenceUnavailableReason,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
		this.name = 'PersistenceUnavailableError'
	}
}

/** The uncancellable erasure request is waiting; completion carries its eventual decision. */
export class StorageErasurePendingError extends Error {
	readonly code = 'STORAGE_ERASURE_PENDING'
	constructor(
		readonly completion: Promise<import('./persistence').StorageErasureResult | undefined>,
	) {
		super('Sync storage erasure is pending; await completion before treating cleanup as finished')
		this.name = 'StorageErasurePendingError'
		void completion.catch(() => {})
	}
}
