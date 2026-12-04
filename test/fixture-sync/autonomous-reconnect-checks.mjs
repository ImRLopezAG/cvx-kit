import assert from 'node:assert/strict'

// Cells repeat every 12 runs (beforeDelay x registry x restored); 12 covers each once.
const loads = () => {
	const n = Number(process.env.SYNC_BROWSER_AUTONOMOUS_LOADS ?? 12)
	assert.ok(Number.isInteger(n) && n > 0)
	return n
}
// Reproducible timing cells; the SDK's retry jitter remains unmodified.
const random = (seed) => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
const boot = (page, options) =>
	page.evaluate(async (options) => {
		globalThis.autonomous = await syncTest.autonomousOfflineBrowser(options)
	}, options)
const wait = async (page, test, timeout = 5000, argument) => {
	const until = Date.now() + timeout
	while (!(await page.evaluate(test, argument))) {
		if (Date.now() > until) throw Error('Condition timed out after ' + timeout + 'ms')
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}

export async function autonomousReconnectChecks({ context, ready, saveEvidence }) {
	const observations = [],
		rng = random(Number(process.env.SYNC_BROWSER_SEED ?? 1515))
	const retrySockets = process.env.SYNC_BROWSER_RETRY_SOCKETS === '1'
	const refreshOverlap = process.env.SYNC_BROWSER_REFRESH_OVERLAP === '1'
	const total = loads()
	const concurrency = Number(process.env.SYNC_BROWSER_CONCURRENCY ?? 1)
	assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 16)
	let next = 0
	async function run(i) {
		const name = 'autonomous-' + crypto.randomUUID()
		const options = {
			name,
			beforeDelay: [0, 1, 30][i % 3],
			registry: Math.floor(i / 3) % 2 === 1,
			protocolDelay: Math.floor(rng() * 5),
			retrySockets,
		}
		const restored = Math.floor(i / 6) % 2 === 1
		const allowAfter = retrySockets ? 1000 + Math.floor(rng() * 4500) : Math.floor(rng() * 40)
		const page = await context.newPage()
		try {
			await ready(page)
			await boot(page, options)
			await page.evaluate(async () => {
				await autonomous.live()
				await autonomous.saved()
			})
			await ready(page)
			await boot(page, { ...options, offline: true, holdConfirmed: refreshOverlap })
			await wait(page, () => autonomous.frames.at(-1)?.status === 'historical')
			await page.evaluate(() => autonomous.write('queued-edit'))
			// Observe durable storage; never flush, resume, retry, or reopen to drive delivery.
			await wait(page, async () => (await autonomous.inspect()).stored.length === 1)
			if (restored) {
				await ready(page)
				await boot(page, { ...options, offline: true, holdConfirmed: refreshOverlap })
				await wait(page, () => autonomous.frames.at(-1)?.value === 'queued-edit')
			}
			const queued = await page.evaluate(() => autonomous.inspect())
			assert.equal(queued.sent, 0)
			await page.evaluate((delay) => {
				setTimeout(() => autonomous.goOnline(), delay)
			}, allowAfter)
			if (refreshOverlap) {
				await wait(page, () => autonomous.preparations.some((p) => p.confirmed), 30000)
				await page.evaluate(() => autonomous.refreshDuringPreparation())
			}
			await wait(
				page,
				async (restored) => {
					const s = await autonomous.inspect()
					return (
						s.sent === 1 &&
						s.stored.length === 0 &&
						s.writes.pending.length === 0 &&
						(!restored || s.outcomes.some((entry) => entry.settled.result === 'null')) &&
						s.status === 'live'
					)
				},
				retrySockets ? 30000 : 5000,
				restored,
			)
			const result = await page.evaluate(() => autonomous.inspect())
			assert.equal(result.sent, 1)
			assert.equal(result.rows[0]?.name, 'queued-edit')
			assert.deepEqual(result.errors, [])
			assert.deepEqual(result.failed, [])
			assert(result.outcomes.every((entry) => entry.settled.result === 'null' && !entry.settled.error && !entry.settled.unknown))
			if (restored) assert.equal(result.outcomes.length, 1)
			if (!restored) assert.equal(result.caller, 'resolved')
			observations.push({ i, options, restored, allowAfter, refreshOverlap, pass: true, result })
		} catch (error) {
			observations.push({
				i,
				options,
				restored,
				allowAfter,
				refreshOverlap,
				pass: false,
				error: error.message,
				result: await page.evaluate(() => globalThis.autonomous?.inspect()).catch(() => null),
			})
		} finally {
			await page.close()
		}
		if (observations.length % 20 === 0)
			console.log(
				'AUTONOMOUS',
				observations.length,
				'failures',
				observations.filter((x) => !x.pass).length,
			)
	}
	await Promise.all(
		Array.from({ length: concurrency }, async () => {
			while (next < total) await run(next++)
		}),
	)
	observations.sort((a, b) => a.i - b.i)
	saveEvidence('autonomous-reconnect', observations)
	const failures = observations.filter((x) => !x.pass)
	return failures.length ? failures.slice(0, 2) : true
}

export async function interruptedStorageChecks({ context, ready, saveEvidence }) {
	const observations = []
	const variants = [
		'delete-issued',
		'deleted',
		'purge-race',
		'purge-settled',
		'scopes-only',
		'outbox-only',
		'missing-index',
		'markers',
		'holds',
		'engine-id',
		// fuzz 0..5 already reach every schema version (1-3), each missing store, the missing
		// id index, markers, holds and engine ids; higher seeds only recombine them.
		...Array.from({ length: Number(process.env.SYNC_BROWSER_STORAGE_FUZZ ?? 6) }, (_, i) => 'fuzz-' + i),
	]
	const rounds = Number(process.env.SYNC_BROWSER_STORAGE_ROUNDS ?? 2)
	for (const variant of variants) {
		const name = 'interrupted-' + crypto.randomUUID()
		const fuzz = variant.startsWith('fuzz-') ? Number(variant.slice(5)) : null
		let page = await context.newPage()
		try {
			await ready(page)
			await boot(page, { name, registry: true })
			await page.evaluate(async () => {
				await autonomous.live()
				await autonomous.saved()
			})
			await page.evaluate(
				({ name, variant }) => {
					globalThis.crash = { stage: 'delete-issued' }
					const request = indexedDB.deleteDatabase(name)
					request.onerror = () => {
						crash.error = String(request.error)
					}
					request.onsuccess = () => {
						crash.stage = 'deleted'
						if (variant === 'deleted' || variant === 'delete-issued') return
						crash.stage = 'purge-started'
						void autonomous.kit.purge().then(
							() => {
								crash.stage = 'purge-settled'
							},
							(error) => {
								crash.stage = 'purge-settled'
								crash.error = { message: error.message, code: error.code }
							},
						)
					}
				},
				{ name, variant },
			)
			// Terminate the document with no kit/adapter cleanup at each crash boundary.
			if (variant !== 'delete-issued') await wait(page, () => crash.stage !== 'delete-issued')
			if (!['delete-issued', 'deleted', 'purge-race'].includes(variant))
				await wait(page, () => crash.stage === 'purge-settled')
			const crashAt = await page.evaluate(() => crash)
			await page.close()
			page = await context.newPage()
			await ready(page)
			if (!['delete-issued', 'deleted', 'purge-race', 'purge-settled'].includes(variant)) {
				await page.evaluate(
					async ({ name, variant, fuzz }) => {
						const req = (r) =>
							new Promise((yes, no) => {
								r.onsuccess = () => yes(r.result)
								r.onerror = () => no(r.error)
							})
						await req(indexedDB.deleteDatabase(name))
						const open = indexedDB.open(name, fuzz === null ? 2 : 1 + (fuzz % 3))
						open.onupgradeneeded = () => {
							const db = open.result
							if (variant !== 'outbox-only' && (fuzz === null || fuzz % 4 !== 0))
								db.createObjectStore('scopes')
							if (variant !== 'scopes-only' && (fuzz === null || fuzz % 4 !== 1)) {
								const store = db.createObjectStore('outbox')
								for (const [key, path] of Object.entries({
									scope: 'scope',
									head: ['scope', 'kind'],
									id: ['scope', 'id'],
									client: ['scope', 'clientKey'],
									dependency: ['scope', 'dependsOn'],
								}))
									if (
										!(variant === 'missing-index' && key === 'head') &&
										!(fuzz !== null && fuzz % 5 === 0 && key === 'id')
									)
										store.createIndex(key, path, { unique: key === 'id' })
							}
						}
						const db = await req(open)
						if (
							db.objectStoreNames.contains('scopes') &&
							(['markers', 'holds', 'engine-id'].includes(variant) || fuzz !== null)
						) {
							const tx = db.transaction('scopes', 'readwrite'),
								store = tx.objectStore('scopes')
							if (variant === 'markers' || (fuzz !== null && fuzz % 2 === 0))
								store.put({ rows: [], markers: [{ key: null, generation: 'interrupted' }] }, 'A')
							if (variant === 'holds' || (fuzz !== null && fuzz % 3 === 0))
								store.put({ held: true, next: 0, count: 0, bytes: 0 }, ['A', 'outbox-meta'])
							if (variant === 'engine-id' || (fuzz !== null && fuzz % 3 === 1))
								store.put(
									{
										held: false,
										next: 0,
										count: 0,
										bytes: 0,
										engine: { clientId: 'interrupted-engine', next: 42 },
									},
									['A', 'outbox-meta'],
								)
							await new Promise((yes, no) => {
								tx.oncomplete = yes
								tx.onabort = () => no(tx.error)
							})
						}
						db.close()
					},
					{ name, variant, fuzz },
				)
			}
			for (let reload = 0; reload < rounds; reload++) {
				await ready(page)
				await boot(page, { name, registry: true, beforeDelay: [0, 1, 30][reload % 3] })
				await wait(
					page,
					() =>
						autonomous.errors.length > 0 ||
						(autonomous.frames.at(-1)?.count === 1 &&
							autonomous.rows.utils.getState().status === 'live'),
				)
				const result = await page.evaluate(() => autonomous.snapshot())
				observations.push({ variant, reload, crashAt, pass: true, result })
			}
		} catch (error) {
			observations.push({
				variant,
				pass: false,
				error: error.message,
				result: await page.evaluate(() => globalThis.autonomous?.snapshot()).catch(() => null),
			})
		} finally {
			await page.close()
		}
	}
	saveEvidence('interrupted-storage', observations)
	const failures = observations.filter((x) => !x.pass)
	return failures.length ? failures : true
}
