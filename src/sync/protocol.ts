/* oxlint-disable anti-slop/no-runtime-typeof -- Decode the narrow control envelope at the Convex error boundary. */
import { ConvexError } from 'convex/values'

/** A duplicate has no stored result. The application mutation's result type stays unchanged. */
export type SyncEngineAcknowledgement = { _sync: 'already-applied'; clientId: string; seq: number }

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
