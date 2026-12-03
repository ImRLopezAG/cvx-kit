/** Observe the same scheduled workflow; never restart it or resubmit a decision. */
export async function waitForApprovalDecision(readStatus) {
	const started = Date.now()
	// Hosted CI exhausted 60 s (about 70 s including the last CLI read) while
	// still inProgress. Allow three minutes; terminal failures still fail at once.
	const deadline = started + 180_000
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
