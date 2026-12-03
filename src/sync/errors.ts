/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Opaque SDK and host failures are normalized at the public boundary. */
/** Fallback for kit-generated failures without a more specific lifecycle code. */
export class SyncError extends Error {
	readonly code = 'SYNC_FAILED'
}

/** Normalize opaque failures once at the boundary while preserving typed lifecycle errors. */
export function normalizeError(
	cause: unknown,
	fallbackCode = 'QUERY_FAILED',
	fallbackMessage = 'Query failed without an error message',
): Error & { code: string } {
	const details = cause !== null && typeof cause === 'object' ? cause : undefined
	const message =
		details && 'message' in details && typeof details.message === 'string' && details.message.trim()
			? details.message
			: typeof cause === 'string' && cause.trim()
				? cause
				: fallbackMessage
	const data =
		details && 'data' in details && details.data !== null && typeof details.data === 'object'
			? details.data
			: undefined
	const code =
		details && 'code' in details && typeof details.code === 'string' && details.code.trim()
			? details.code
			: data && 'code' in data && typeof data.code === 'string' && data.code.trim()
				? data.code
				: fallbackCode
	if (
		cause instanceof Error &&
		cause.message.trim() &&
		details &&
		'code' in details &&
		typeof details.code === 'string' &&
		details.code.trim() &&
		(!Object.isExtensible(cause) ||
			Object.getOwnPropertyDescriptor(cause, 'message')?.configurable === false ||
			Object.getOwnPropertyDescriptor(cause, 'code')?.configurable === false)
	) {
		// SAFETY: an immutable typed error already exposes both required fields.
		return cause as Error & { code: string }
	}
	const reusable =
		cause instanceof Error &&
		Object.isExtensible(cause) &&
		Object.getOwnPropertyDescriptor(cause, 'message')?.configurable !== false &&
		Object.getOwnPropertyDescriptor(cause, 'code')?.configurable !== false
	const error = reusable ? cause : new Error(message, { cause })
	if (!reusable && cause instanceof Error) error.name = cause.name
	if (!reusable && details && 'data' in details)
		Object.defineProperty(error, 'data', { value: details.data, enumerable: true })
	Object.defineProperty(error, 'message', {
		value: error.message.trim() ? error.message : message,
		enumerable: true,
		configurable: true,
		writable: true,
	})
	if (!('code' in error) || typeof error.code !== 'string' || !error.code.trim())
		Object.defineProperty(error, 'code', { value: code, enumerable: true, configurable: true })
	// SAFETY: the boundary installs both readable fields above.
	return error as Error & { code: string }
}
