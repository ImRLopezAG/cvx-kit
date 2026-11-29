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
	constructor(
		public readonly reason: PersistenceUnavailableReason,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
		this.name = 'PersistenceUnavailableError'
	}
}
