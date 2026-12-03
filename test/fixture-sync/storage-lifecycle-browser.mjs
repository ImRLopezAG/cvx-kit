import { registryRecoveryBrowser } from './registry-recovery-browser.mjs'

/** Delete storage under a mounted provider without using a write to discover it. */
export async function storageLifecycleBrowser({ name }) {
	const fixture = await registryRecoveryBrowser({ name })
	const until = async (check) => {
		const deadline = performance.now() + 2500
		while (!check()) {
			if (performance.now() > deadline)
				throw Error('storage retirement did not reach mounted scope')
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
	}
	try {
		await fixture.live()
		const before = fixture.messages.filter((message) => message.type === 'Mutation').length
		await new Promise((resolve, reject) => {
			const deletion = indexedDB.deleteDatabase(name)
			deletion.onsuccess = resolve
			deletion.onerror = () => reject(deletion.error)
		})
		await until(() => fixture.errors.length > 0)
		const stale = fixture.rows.utils.getState()
		const writes = fixture.rows.utils.getWriteState()
		const rows = fixture.rows.toArray.map((row) => row._id)
		const dependent = fixture.dependent.toArray.map((row) => row._id)
		let rejected
		try {
			await fixture.write()
		} catch (cause) {
			rejected = { code: cause.code, storageReplaced: cause.storageReplaced }
		}
		await fixture.retry()
		await fixture.live()
		const afterRetry = fixture.messages.filter((message) => message.type === 'Mutation').length
		await fixture.write()
		return {
			errorBeforeWrite: fixture.errors.length > 0,
			status: stale.status,
			storageUnavailable: writes.storageUnavailable,
			rows,
			dependent,
			rejected,
			noReplay: before === afterRetry,
			explicitWrites:
				fixture.messages.filter((message) => message.type === 'Mutation').length - afterRetry,
			recovered: fixture.rows.utils.getState().status,
		}
	} finally {
		await fixture.close()
	}
}
