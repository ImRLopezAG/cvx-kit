// @vitest-environment node
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { waitForApprovalDecision } from '../scripts/approval-smoke-wait.mjs'

afterEach(() => vi.useRealTimers())

it('allows the same scheduled approval to become ready after the hosted-runner failure window', async () => {
	vi.useFakeTimers()
	vi.setSystemTime(0)
	const read = vi.fn(() => ({
		run: { state: 'pending', currentStepKey: Date.now() >= 90_000 ? 'releaseDecision' : undefined },
		execution: { type: 'inProgress' },
	}))
	const result = waitForApprovalDecision(read)
	await Promise.all([
		expect(result).resolves.toMatchObject({ elapsedMs: 90_000, polls: 181 }),
		vi.advanceTimersByTimeAsync(90_000),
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
		expect(result).rejects.toThrow(/after 180000 ms \(360 polls\).*inProgress/),
		vi.advanceTimersByTimeAsync(180_000),
	])
})
