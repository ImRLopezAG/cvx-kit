import assert from 'node:assert/strict'

/** The caller bundles deliveryPredictionBrowser into syncTest and reinjects it after navigation. */
export async function deliveryReloadChecks({ page, ready }) {
	const results = []
	async function waitState(test) {
		const deadline = Date.now() + 5000
		while (true) {
			const state = await page.evaluate(() => deliveryFixture.inspect())
			if (test(state)) return state
			if (Date.now() > deadline) throw Error('Delivery did not settle: ' + JSON.stringify(state))
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
	}
	for (const mode of ['kit-close', 'standalone-close', 'plain-reload']) {
		await ready(page)
		const name = 'delivery-reload-' + mode + '-' + Date.now()
		await page.evaluate(
			async ({ name, mode }) => {
				globalThis.deliveryFixture = await syncTest.deliveryPredictionBrowser({
					name,
					standalone: mode === 'standalone-close',
				})
				deliveryFixture.offline()
				await deliveryFixture.sample('queued')
			},
			{ name, mode },
		)
		await waitState((state) => state.stored.length === 1)
		const before = await page.evaluate(() => deliveryFixture.inspect())
		assert.equal(before.sent, 0)
		assert.equal(before.callers[0].status, 'pending')
		if (mode !== 'plain-reload') {
			await page.evaluate(() => deliveryFixture.close())
			const caller = await page.evaluate(() => deliveryFixture.callerStates()[0])
			assert.equal(caller.code, 'WRITE_STORED_ON_CLOSE')
		}
		// Real navigation destroys the old JS lifetime. No flush/resume/retry/preload after opening.
		await page.reload()
		await ready(page)
		await page.evaluate(
			async ({ name, mode }) => {
				globalThis.deliveryFixture = await syncTest.deliveryPredictionBrowser({
					name,
					standalone: mode === 'standalone-close',
				})
			},
			{ name, mode },
		)
		const after = await waitState((state) => state.sent === 1 && state.writes.pendingCount === 0)
		assert.equal(after.sent, 1)
		assert.equal(after.writes.held, false)
		assert.equal(after.writes.online, true)
		assert.equal(after.rows.filter((row) => row.name === 'insert-queued').length, 1)
		results.push({ mode, sent: after.sent, pending: after.writes.pendingCount })
		await page.evaluate(() => deliveryFixture.close())
	}
	return results
}
