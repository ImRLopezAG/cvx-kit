/* oxlint-disable anti-slop/no-runtime-typeof -- Decode the narrow control envelope at the Convex error boundary. */
import { ConvexError, type Value } from 'convex/values'

/** A duplicate may include its exact retained result; older servers omit it. */
export type SyncEngineAcknowledgement = {
	_sync: 'already-applied'
	clientId: string
	seq: number
	result?: Value
}

export function isSyncEngineAcknowledgement(
	error: unknown,
): error is ConvexError<SyncEngineAcknowledgement> {
	if (!(error instanceof ConvexError)) return false
	const data = error.data
	return (
		data !== null &&
		typeof data === 'object' &&
		!Array.isArray(data) &&
		'_sync' in data &&
		data._sync === 'already-applied' &&
		'clientId' in data &&
		typeof data.clientId === 'string' &&
		'seq' in data &&
		typeof data.seq === 'number'
	)
}
