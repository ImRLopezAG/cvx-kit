import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'

// Serialized into each document; only the installed SDK and kit come from the runner bundle.
async function openDocument({ sdk, name, tab, offline = false }) {
	const {
		ConvexClient,
		ConvexReactClient,
		createKit,
		indexedDbAdapter,
		createBrowserInvalidationChannel,
		makeFunctionReference,
	} = globalThis.syncTest
	let socket,
		connections = 0,
		tick = 0
	const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
	let version = { querySet: 0, identity: 0, ts: timestamp(0) }
	class Socket {
		readyState = 1
		sent = []
		constructor() {
			socket = this
			connections++
			// Keep the controlled server alive while the browser clock advances.
			this.heartbeat = setInterval(() => {
				if (this.opened && this.readyState === 1)
					this.onmessage?.({ data: JSON.stringify({ type: 'Ping' }) })
			}, 5000)
		}
		send(raw) {
			this.sent.push(JSON.parse(raw))
		}
		close() {
			clearInterval(this.heartbeat)
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
		}
	}
	const SDK = sdk === 'simple' ? ConvexClient : ConvexReactClient
	const client = new SDK('https://phase29.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const messages = [],
		frames = [],
		errors = []
	const unhandled = (event) => errors.push(String(event.reason))
	addEventListener('unhandledrejection', unhandled)
	const channel = createBrowserInvalidationChannel(name)
	const offChannel = channel.subscribe((message) => messages.push(message))
	const adapter = await indexedDbAdapter({ name, channel })
	const kit = createKit({ client, adapter, channel, scope: 'A' })
	const rows = kit.collection({ id: 'rows', query: makeFunctionReference('phase29:rows') })
	const offRows = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
	const adds = () =>
		socket.sent
			.filter((m) => m.type === 'ModifyQuerySet')
			.flatMap((m) => m.modifications)
			.filter((m) => m.type === 'Add')
	function open() {
		socket.opened = true
		version = { querySet: 0, identity: 0, ts: timestamp(0) }
		socket.onopen?.()
	}
	function deliver(kind, id = 'fresh-' + tab) {
		const endVersion = {
			querySet: socket.sent.filter((m) => m.type === 'ModifyQuerySet').at(-1).newVersion,
			identity:
				(socket.sent.filter((m) => m.type === 'Authenticate').at(-1)?.baseVersion ?? -1) + 1,
			ts: timestamp(++tick),
		}
		const modification =
			kind === 'success'
				? {
						type: 'QueryUpdated',
						queryId: adds()[0].queryId,
						value: [{ _id: id }],
						logLines: [],
						journal: null,
					}
				: {
						type: 'QueryFailed',
						queryId: adds()[0].queryId,
						errorMessage: 'Server Error Function execution timed out',
						logLines: [],
						journal: null,
					}
		if (kind === 'structured') modification.errorData = { code: 'DENIED' }
		socket.onmessage?.({
			data: JSON.stringify({
				type: 'Transition',
				startVersion: version,
				endVersion,
				modifications: [modification],
			}),
		})
		version = endVersion
	}
	const ready = rows.preload()
	client.setAuth(async () => 'viewer-A')
	if (offline) {
		void ready.catch(() => {})
	} else {
		await new Promise((resolve) => setTimeout(resolve, 10))
		open()
		deliver('success', 'own-' + tab)
		// Warm hydration may finish after the first native transition.
		const initialAnswers = setInterval(() => deliver('success', 'own-' + tab), 10)
		try {
			await ready
			await rows.utils.awaitSync()
		} finally {
			clearInterval(initialAnswers)
		}
	}
	globalThis.phase29Plain = {
		open,
		deliver,
		async snapshot() {
			return {
				tab,
				rows: rows.toArray.map((row) => row._id),
				status: rows.utils.getState().status,
				connections,
				messages: [...messages],
				markers: await adapter.pending('A'),
				versions: await adapter.markerVersions('A'),
				entries: await adapter.entries('A'),
				frames: [...frames],
				errors: [...errors],
			}
		},
		clearFrames() {
			frames.length = 0
		},
		async close() {
			offRows.unsubscribe()
			offChannel()
			await kit.close()
			if (!socket.opened) open()
			await client.close()
			await adapter.close()
			channel.close()
			removeEventListener('unhandledrejection', unhandled)
		},
	}
}

async function until(check, label) {
	const deadline = Date.now() + 10000
	while (!(await check())) {
		if (Date.now() > deadline) throw Error(label)
		await pause(10)
	}
}

/** Actual same-origin documents share IndexedDB and BroadcastChannel, never JS objects. */
export async function phase29PlainQueryChecks({ browser, ready, saveEvidence }) {
	const observations = []
	// One cell per scenario (each a distinct retry path); SDK and document count rotate so each
	// SDK meets one and several peers. Three documents is the smallest "more than one peer".
	for (const [sdk, documents, scenario] of [
		['simple', 2, 'plain-once'],
		['react', 2, 'plain-persistent-online'],
		['simple', 3, 'plain-persistent-visible'],
		['react', 3, 'structured'],
	]) {
				const context = await browser.newContext(), pages = [], pageErrors = []
				const name = 'phase29-plain-' + crypto.randomUUID()
				const observation = { sdk, documents, scenario, name, checkpoints: [], pageErrors }
				observations.push(observation)
				console.log('CELL', sdk, documents, scenario)
				const structured = scenario === 'structured'
				try {
					await context.route('https://sync.test/**', route => route.fulfill({
						contentType: 'text/html', body: '<!doctype html><title>Phase29b query refusal</title>',
					}))
					for (let tab = 0; tab < documents; tab++) {
						const page = await context.newPage()
						pages.push(page)
						page.on('pageerror', error => pageErrors.push({ tab, message: error.message }))
						await ready(page)
						await page.clock.install()
						await Promise.race([page.evaluate(openDocument, { sdk, name, tab }), pause(15000).then(() => { throw Error('document initialization timeout: ' + tab) })])
						console.log('READY', tab)
					}
					for (const page of pages)
						await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)))
					const states = () => Promise.all(pages.map(page => page.evaluate(() => phase29Plain.snapshot())))
					// Let real IndexedDB tasks finish between virtual-clock steps. Jumping
					// 30s in one turn can expire an unrelated transaction's deadline.
					async function advanceOrigin(milliseconds) {
						while (milliseconds > 0) {
							const step = Math.min(milliseconds, 500)
							await pages[0].clock.runFor(step)
							await states()
							milliseconds -= step
						}
					}
					const invalidations = state => state.messages.filter(message => message.kind === 'invalidate')
					const receipts = state => state.versions.filter(marker => marker.key?.startsWith('plain-refusal:'))
					async function checkpoint(label) {
						const snapshots = await states()
						console.log('CHECKPOINT', label)
						observation.checkpoints.push({ label, snapshots })
						for (const state of snapshots) assert.deepEqual(state.errors, [], label + ': unhandled rejection')
						assert.deepEqual(pageErrors, [])
						return snapshots
					}
					async function offlineReload(label) {
						const page = await context.newPage()
						page.on('pageerror', error => pageErrors.push({ tab: 'reload', message: error.message }))
						try {
							// Both visits construct a fresh installed SDK and kit, without any server answer.
							for (let visit = 0; visit < 2; visit++) {
								await ready(page)
																await Promise.race([page.evaluate(openDocument, { sdk, name, tab: 'offline', offline: true }), pause(10000).then(() => { throw Error('offline initialization timeout') })])
								await until(async () => (await page.evaluate(() => phase29Plain.snapshot())).status === 'error', 'offline hydration did not observe refusal')
								const state = await page.evaluate(() => phase29Plain.snapshot())
								observation.checkpoints.push({ label: label + '-reload-' + visit, snapshots: [state] })
								assert.deepEqual(state.rows, [], label + ': offline reload cannot show refused rows')
								assert.deepEqual(state.entries, [], label + ': disk remains erased')
								assert(state.markers.some(key => key?.startsWith('refusal:')))
								assert.deepEqual(state.errors, [])
								assert(state.frames.every(frame => frame.length === 0), 'reload never flashes historical data')
								// Navigation/closing destroys this offline document without answering its query.

							}
						} finally { await page.close() }
					}
					await until(async () => (await states()).every(state => state.entries.length > 0), 'warm snapshots never persisted')
					await checkpoint('warm shared persistence')
					for (const page of pages) await page.evaluate(() => phase29Plain.clearFrames())
					await pages[0].evaluate(kind => phase29Plain.deliver(kind), structured ? 'structured' : 'plain')
					await until(async () => (await states()).every(state =>
						state.rows.length === 0 && state.status === 'error' &&
						state.markers.some(key => key?.startsWith('refusal:')) && state.entries.length === 0 &&
						(state.tab === 0 || state.connections === (structured ? 1 : 2))), 'first refusal did not hide/fence every document')
					const first = await checkpoint('first failure hides every document')
					for (const state of first.slice(1)) {
						assert.equal(invalidations(state).length, 1, 'one initial announcement')
						assert.equal(invalidations(state)[0].refresh === true, !structured)
						assert(state.frames.some(frame => frame.length === 0), 'peer visibly hides before own answer')
					}
					const initialVersions = first[0].versions
					if (!structured) assert.equal(receipts(first[0]).length, 1, 'origin owns one durable plain receipt')
					if (structured) {
						for (const page of pages) await page.clock.runFor(36001)
						assert((await checkpoint('structured remains refused')).every(state => state.connections === 1 && state.rows.length === 0 && state.status === 'error'))
						await offlineReload('structured fenced')
						await pages[0].evaluate(() => phase29Plain.deliver('success'))
						await until(async () => (await states()).slice(1).every(state => state.connections === 2), 'recover notice did not restart structured peers')
						for (let tab = 1; tab < documents; tab++) {
							assert.deepEqual((await states())[tab].rows, [], 'origin success cannot authorize a peer')
							await pages[tab].evaluate(() => { phase29Plain.open(); phase29Plain.deliver('success') })
						}
					} else {
						for (let tab = 1; tab < documents; tab++)
							await pages[tab].evaluate(() => { phase29Plain.open(); phase29Plain.deliver('success') })
						await until(async () => (await states()).slice(1).every(state => state.rows[0] === 'fresh-' + state.tab), 'peer own answers not admitted')
						for (const page of pages.slice(1)) await page.evaluate(() => phase29Plain.clearFrames())
						async function assertStable(label) {
							const snapshots = await checkpoint(label)
							for (const state of snapshots) {
								assert.deepEqual(state.versions, initialVersions, label + ': marker generations unchanged')
								assert.deepEqual(state.entries, [], label + ': receipt prevents persistence')
								if (state.tab === 0) { assert.deepEqual(state.rows, []); assert.equal(state.status, 'error') }
								else {
									assert.deepEqual(state.rows, ['fresh-' + state.tab])
									assert.equal(state.connections, 2, label + ': at most one peer restart')
									assert.equal(invalidations(state).length, 1, label + ': no repeat announcement')
									assert(state.frames.every(frame => frame.length === 1 && frame[0] === 'fresh-' + state.tab), label + ': no peer blanking')
								}
							}
							return snapshots
						}
						await assertStable('peers live; origin receipt still fences disk')
						await offlineReload('plain refused origin with successful peers')
						const signal = async () => pages[0].evaluate(kind => {
							for (let i = 0; i < 30; i++) {
								if (kind === 'plain-persistent-visible') document.dispatchEvent(new Event('visibilitychange'))
								else { dispatchEvent(new Event('offline')); dispatchEvent(new Event('online')) }
							}
							return document.visibilityState
						}, scenario)
						for (const [index, delay] of [1000, 5000, 30000].entries()) {
							await signal() // Active-cycle signal bursts cannot consume or replenish retry slots.
								await advanceOrigin(delay)
							await until(async () => (await states())[0].connections === index + 2, 'retry missing at ' + delay)
							await pages[0].evaluate(kind => { phase29Plain.open(); phase29Plain.deliver(kind) }, scenario === 'plain-once' ? 'success' : 'plain')
							if (scenario === 'plain-once') break
							await assertStable('repeat refusal-' + delay)
						}
						if (scenario !== 'plain-once') {
							await signal()
							assert.equal((await assertStable('exhausted at 36s; rapid signals ignored'))[0].connections, 4)
								await advanceOrigin(23999)
							await signal()
							assert.equal((await states())[0].connections, 4, 'natural rearm blocked before 60s')
							await pages[0].clock.runFor(2)
							observation.visibility = await signal()
							if (scenario.endsWith('visible')) assert.equal(observation.visibility, 'visible')
							await until(async () => (await states())[0].connections === 5, 'natural signal failed after 60s')
							await assertStable('natural rearm awaiting origin answer')
							await pages[0].evaluate(() => { phase29Plain.open(); phase29Plain.deliver('success') })
						}
					}
					await until(async () => (await states()).every(state => state.rows[0] === 'fresh-' + state.tab), 'own fresh recovery failed')
					await until(async () => (await states()).every(state => !state.markers.some(key => key?.startsWith('refusal:') || key?.startsWith('plain-refusal:'))), 'origin success did not release owned receipt and refusal')
					observation.final = await checkpoint('recovered own live answers and released receipts')
					assert.deepEqual(pageErrors, [])
				} finally {
					saveEvidence('phase29-plain-query-isolation', observations)
					for (const page of pages) await page.evaluate(() => phase29Plain?.close()).catch(() => {})
					await context.close()
				}
			}
	return true
}
