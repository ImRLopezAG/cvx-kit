// @vitest-environment node
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { waitForApprovalDecision } from '../scripts/approval-smoke-wait.mjs'

afterEach(() => vi.useRealTimers())

it('waits on the same scheduled approval until it enters its decision step', async () => {
	vi.useFakeTimers()
	vi.setSystemTime(0)
	const read = vi.fn(() => ({
		run: { state: 'pending', currentStepKey: Date.now() >= 1_500 ? 'releaseDecision' : undefined },
		execution: { type: 'inProgress' },
	}))
	const result = waitForApprovalDecision(read)
	await Promise.all([
		expect(result).resolves.toMatchObject({ elapsedMs: 1_500, polls: 4 }),
		vi.advanceTimersByTimeAsync(1_500),
	])
})

it.each(['failed', 'canceled', 'completed'])('fails immediately for %s execution', async (type) => {
	const read = vi.fn(() => ({ run: { state: 'pending' }, execution: { type } }))
	await expect(waitForApprovalDecision(read)).rejects.toThrow('ended before decision readiness')
	expect(read).toHaveBeenCalledTimes(1)
})

it('bounds a genuinely stuck workflow and includes its last status', async () => {
	vi.useFakeTimers()
	vi.setSystemTime(0)
	const read = vi.fn(() => ({ run: { state: 'pending' }, execution: { type: 'inProgress' } }))
	const result = waitForApprovalDecision(read)
	await Promise.all([
		expect(result).rejects.toThrow(/after 60000 ms \(120 polls\).*inProgress/),
		vi.advanceTimersByTimeAsync(60_000),
	])
})
