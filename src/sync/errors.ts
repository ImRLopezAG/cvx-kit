/** Fallback for kit-generated failures without a more specific lifecycle code. */
export class SyncError extends Error {
	readonly code = 'SYNC_FAILED'
}
