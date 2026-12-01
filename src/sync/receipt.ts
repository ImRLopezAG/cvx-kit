/** Native confirmation with an independent durable-admission receipt. */
export type DeliveryReply<T> = Promise<T> & { readonly stored: Promise<void> }

export function rejectedDeliveryReply<T = never>(cause: unknown): DeliveryReply<T> {
	const reply = Promise.reject<T>(cause)
	const stored = Promise.reject<void>(cause)
	void reply.catch(() => {})
	void stored.catch(() => {})
	return Object.assign(reply, { stored })
}

/** Explicit purge removed a write before it could reach the native client. */
export class WritesPurgedError extends Error {
	readonly code = 'WRITES_PURGED'
	constructor() {
		super('Writes purged')
		this.name = 'WritesPurgedError'
	}
}
/** Purge removed recovery state for a send whose server outcome is unavailable. */
export class WriteOutcomeUnknownError extends Error {
	readonly code = 'WRITE_OUTCOME_UNKNOWN'
	constructor() {
		super('Writes purged after native handoff; the server outcome is unknown')
		this.name = 'WriteOutcomeUnknownError'
	}
}

