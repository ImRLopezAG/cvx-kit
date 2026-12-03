import { SyncError } from './errors'
import { persistenceCheck, type PersistenceCleanup, type SyncPersistence } from './persistence'
export type PersistenceCheckReport = {
	ok: boolean
	status: 'passed' | 'failed' | 'timeout'
	elapsedMs: number
	cleanup: PersistenceCleanup
	error?: { name: string; message: string }
}
/** Development probe on a disposable scope. A deadline bounds the report, not driver effects. */
export async function checkPersistenceReport(
	driver: SyncPersistence,
	options: { timeoutMs?: number } = {},
): Promise<PersistenceCheckReport> {
	const timeoutMs = options.timeoutMs ?? 5000
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
		throw new SyncError('timeoutMs must be a positive safe integer')
	const start = performance.now()
	let timer: ReturnType<typeof setTimeout> | undefined
	let cleanup: PersistenceCleanup = { status: 'pending', scopes: [], failures: [] }
	const run = persistenceCheck(driver, (status) => {
		cleanup = { ...status, failures: [...status.failures] }
	}).then(
		() => ({ status: 'passed' as const }),
		(cause) => ({
			status: 'failed' as const,
			error: {
				name: cause instanceof Error ? cause.name : 'Error',
				message: cause instanceof Error ? cause.message : String(cause),
			},
		}),
	)
	try {
		const result = await Promise.race([
			run,
			new Promise<{ status: 'timeout' }>((resolve) => {
				timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs)
				timer.unref?.()
			}),
		])
		return {
			...result,
			cleanup,
			ok: result.status === 'passed',
			elapsedMs: performance.now() - start,
		}
	} finally {
		clearTimeout(timer)
	}
}
