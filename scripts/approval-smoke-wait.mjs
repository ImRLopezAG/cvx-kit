/** Observe the same scheduled workflow; never restart it or resubmit a decision. */
export async function waitForApprovalDecision(readStatus) {
	const started = Date.now()
	// Against a running backend the workflow reaches its decision in about a
	// second. A run still inProgress after a minute is stuck, not slow: the
	// callback wait uses the same bound, and the caller dumps workflow state.
	const deadline = started + 60_000
	let status,
		polls = 0
	while (Date.now() < deadline) {
		status = readStatus()
		polls++
		if (
			status?.run.state !== 'pending' ||
			['failed', 'canceled', 'completed'].includes(status?.execution?.type)
		)
			throw new Error(`Approval ended before decision readiness: ${JSON.stringify(status)}`)
		if (status.run.currentStepKey === 'releaseDecision')
			return { status, polls, elapsedMs: Date.now() - started }
		await new Promise((resolve) => setTimeout(resolve, 500))
	}
	throw new Error(
		`Approval did not become decision-ready after ${Date.now() - started} ms (${polls} polls): ${JSON.stringify(status)}`,
	)
}
