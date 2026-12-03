import { normalizeError } from '../normalize-error'
/** Native confirmation with an independent durable-admission receipt. */
export type DeliveryReply<T> = Promise<T> & { readonly stored: Promise<void> }

export function rejectedDeliveryReply<T = never>(cause: unknown): DeliveryReply<T> {
	cause = writeError(cause)
	const reply = Promise.reject<T>(cause)
	const stored = Promise.reject<void>(cause)
	void reply.catch(() => {})
	void stored.catch(() => {})
	return Object.assign(reply, { stored })
}

export const writeError = (cause: unknown) =>
	normalizeError(cause, 'WRITE_FAILED', 'Write failed without an error message')

/** Explicit purge removed a write before it could reach the native client. */
export class WritesPurgedError extends Error {
	readonly code = 'WRITES_PURGED'
	constructor() {
		super('Writes purged')
		this.name = 'WritesPurgedError'
	}
}
/** The write's original native result can no longer be recovered. */
export class WriteOutcomeUnknownError extends Error {
	readonly code = 'WRITE_OUTCOME_UNKNOWN'
	constructor(message = 'Writes purged after native handoff; the server outcome is unknown') {
		super(message)
		this.name = 'WriteOutcomeUnknownError'
	}
}
