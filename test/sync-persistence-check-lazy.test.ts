// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { memoryAdapter, persistenceCheck, type PersistenceCleanup } from '../src/sync/persistence'
import { checkPersistenceReport } from '../src/sync/self-check'

const gate = vi.hoisted(() => {
	let release!: () => void
	const pending = new Promise<void>((resolve) => {
		release = resolve
	})
	return { pending, release }
})
vi.mock('../src/sync/persistence-check', async (original) => {
	await gate.pending
	return original()
})

test('conformance initializes cleanup before deferred loading and report deadline covers loading', async () => {
	const adapter = memoryAdapter()
	const observed: PersistenceCleanup[] = []
	const check = persistenceCheck(adapter, (cleanup) => observed.push({ ...cleanup }))
	expect(observed).toHaveLength(1)
	expect(observed[0].status).toBe('pending')
	expect(observed[0].scopes).toHaveLength(2)
	expect(observed[0].scopes.every((scope) => scope.startsWith('cvx-kit/conformance/'))).toBe(true)
	try {
		const report = await checkPersistenceReport(adapter, { timeoutMs: 5 })
		expect(report.status).toBe('timeout')
		expect(report.cleanup.status).toBe('pending')
		expect(report.cleanup.scopes).toHaveLength(2)
	} finally {
		gate.release()
		await check
	}
	expect(observed.at(-1)?.status).toBe('passed')
	for (const scope of observed[0].scopes) expect(await adapter.entries(scope)).toEqual([])
})
