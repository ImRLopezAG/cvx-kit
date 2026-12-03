import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'

// Serialized into each document; only the installed SDK and kit come from the runner bundle.
async function openDocument({ sdk, name, tab }) {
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
	await new Promise((resolve) => setTimeout(resolve, 10))
	open()
	deliver('success', 'own-' + tab)
	// A warm shared store may finish loading after the first server transition.
	// Keep sending genuine newer answers until this document confirms its own result.
	const initialAnswers = setInterval(() => deliver('success', 'own-' + tab), 10)
	try {
		await ready
		await rows.utils.awaitSync()
	} finally {
		clearInterval(initialAnswers)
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
	for (const sdk of ['simple', 'react'])
		for (const documents of [2, 4])
			for (const scenario of ['plain-online', 'plain-visible', 'structured']) {
				const context = await browser.newContext(),
					pages = [],
					pageErrors = []
				const name = 'phase29-plain-' + crypto.randomUUID()
				const observation = { sdk, documents, scenario, name, checkpoints: [], pageErrors }
				observations.push(observation)
				try {
					await context.route('https://sync.test/**', (route) =>
						route.fulfill({
							contentType: 'text/html',
							body: '<!doctype html><title>Phase29 plain query isolation</title>',
						}),
					)
					for (let tab = 0; tab < documents; tab++) {
						const page = await context.newPage()
						pages.push(page)
						page.on('pageerror', (error) => pageErrors.push({ tab, message: error.message }))
						await ready(page)
						await page.clock.install()
						await page.evaluate(openDocument, { sdk, name, tab })
					}
					for (const page of pages) {
						await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)))
					}
					const states = () =>
						Promise.all(pages.map((page) => page.evaluate(() => phase29Plain.snapshot())))
					async function checkpoint(label, badEmpty = true) {
						const snapshots = await states()
						observation.checkpoints.push({ label, snapshots })
						for (const state of snapshots) {
							assert.deepEqual(
								state.errors,
								[],
								`${sdk}/${documents}/${scenario}: unhandled errors`,
							)
							if (badEmpty && state.tab === 0) {
								assert.deepEqual(state.rows, [])
								assert.equal(state.status, 'error')
							} else if (scenario !== 'structured') {
								assert.deepEqual(
									state.rows,
									['own-' + state.tab],
									`${label}: good document keeps its own answer`,
								)
								assert(
									state.frames.every(
										(frame) => frame.length === 1 && frame[0] === 'own-' + state.tab,
									),
									`${label}: peer never flashes empty or another answer`,
								)
							}
							if (scenario !== 'structured') {
								assert(
									!state.messages.some((message) => message.kind === 'invalidate'),
									`${label}: no plain refusal broadcast`,
								)
								assert(
									!state.markers.some((key) => key?.startsWith('refusal:')),
									`${label}: no shared durable refusal`,
								)
								if (state.tab > 0)
									assert.equal(state.connections, 1, `${label}: healthy peers never restart`)
							}
						}
						return snapshots
					}
					for (const page of pages) await page.evaluate(() => phase29Plain.clearFrames())
					await pages[0].evaluate(
						(kind) => phase29Plain.deliver(kind),
						scenario === 'structured' ? 'structured' : 'plain',
					)
					await until(
						async () => (await states())[0].status === 'error',
						'failing tab did not hide rows',
					)
					if (scenario === 'structured') {
						await until(
							async () =>
								(await states()).every(
									(state) =>
										state.status === 'error' &&
										state.rows.length === 0 &&
										state.markers.some((key) => key?.startsWith('refusal:')),
								),
							'structured refusal did not fence every document',
						)
						await checkpoint('structured peers hidden')
						for (const page of pages) await page.clock.runFor(36001)
						assert(
							(await states()).every((state) => state.connections === 1),
							'structured errors do not auto retry',
						)
						await pages[0].evaluate(() => phase29Plain.deliver('success'))
						await until(
							async () => (await states())[0].rows[0] === 'fresh-0',
							'origin failed fresh recovery',
						)
						await until(
							async () => (await states()).slice(1).every((state) => state.connections === 2),
							'peers did not request their own answer',
						)
						for (let tab = 1; tab < documents; tab++) {
							const before = await pages[tab].evaluate(() => phase29Plain.snapshot())
							assert.deepEqual(before.rows, [], 'origin answer cannot authorize another document')
							await pages[tab].evaluate(() => {
								phase29Plain.open()
								phase29Plain.deliver('success')
							})
						}
					} else {
						await checkpoint('first plain failure')
						for (const [index, delay] of [1000, 5000, 30000].entries()) {
							await pages[0].clock.runFor(delay)
							await until(
								async () => (await states())[0].connections === index + 2,
								'retry did not restart at ' + delay,
							)
							await pages[0].evaluate(() => {
								phase29Plain.open()
								phase29Plain.deliver('plain')
							})
							await checkpoint('retry-' + delay)
						}
						await pages[0].clock.runFor(36001)
						assert.equal(
							(await checkpoint('exhausted'))[0].connections,
							4,
							'no forever query timer',
						)
						if (scenario === 'plain-online') {
							await pages[0].evaluate(() => {
								dispatchEvent(new Event('offline'))
								dispatchEvent(new Event('online'))
							})
						} else {
							// Headless Chromium keeps all documents visible when tabs activate.
							// Deliver the platform event with the real (unmodified) visible state.
							observation.visibility = await pages[0].evaluate(() => {
								const state = document.visibilityState
								document.dispatchEvent(new Event('visibilitychange'))
								return state
							})
							assert.equal(observation.visibility, 'visible')
						}
						await until(
							async () => (await states())[0].connections === 5,
							'natural trigger failed to rearm ' + scenario,
						)
						await checkpoint('natural trigger, waiting own answer')
						await pages[0].evaluate(() => {
							phase29Plain.open()
							phase29Plain.deliver('success')
						})
					}
					await until(
						async () =>
							(await states()).every(
								(state) =>
									state.rows[0] ===
									(state.tab === 0 || scenario === 'structured' ? 'fresh-' : 'own-') + state.tab,
							),
						'fresh own answers failed recovery',
					)
					observation.final = await states()
					assert.deepEqual(pageErrors, [])
				} finally {
					saveEvidence('phase29-plain-query-isolation', observations)
					for (const page of pages) await page.evaluate(() => phase29Plain?.close()).catch(() => {})
					await context.close()
				}
			}
	return true
}
