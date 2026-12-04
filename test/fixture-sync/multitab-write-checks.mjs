import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
const ts = (n) => Buffer.from([n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0]).toString('base64')
async function until(check, label, ms = 20000) {
	const deadline = Date.now() + ms
	while (!(await check())) {
		if (Date.now() > deadline) throw Error(label)
		await pause(10)
	}
}

/** Fresh peer per matrix cell. Native IDs are scoped by SDK session, never by tab or logical index. */
export async function multitabWriteChecks({
	browser,
	ready,
	saveEvidence,
	cases: requestedCases,
	evidenceLabel = 'phase27b-multitab-writes',
}) {
	const observations = []
	// Pairwise cover of sdk x documents x serverLedger x restart: every pair of values meets
	// once. Three documents is the smallest with more than one peer; four took the same path.
	const cases = requestedCases ?? [
		{ sdk: 'simple', documents: 2, serverLedger: false, restart: 'writer' },
		{ sdk: 'simple', documents: 3, serverLedger: true, restart: 'peers' },
		{ sdk: 'react', documents: 2, serverLedger: true, restart: 'peers' },
		{ sdk: 'react', documents: 3, serverLedger: false, restart: 'peers' },
		{ sdk: 'react', documents: 3, serverLedger: true, restart: 'writer' },
	]
	const runCase = async (options) => {
		const context = await browser.newContext(),
			pages = [],
			connections = new Map(),
			native = new Map(),
			ledger = new Map(),
			applications = [],
			events = [],
			timers = new Set()
		const { documents, restart, lifecycle } = options
		const name = 'phase27b-' + crypto.randomUUID()
		const heldTabs = new Set()
		let departedWriter
		let tick = 0,
			latest = -1,
			restartDone = false
		const event = (type, detail = {}) => events.push({ type, at: Date.now(), ...detail })
		const later = (work, delay = 500) => {
			const timer = setTimeout(() => {
				timers.delete(timer)
				void work().catch((error) => event('fixture-error', { message: error.message }))
			}, delay)
			timers.add(timer)
		}
		const emit = async (connection, message) => {
			if (!pages[connection.tab - 1] || pages[connection.tab - 1].isClosed()) return
			return pages[connection.tab - 1].evaluate((payload) => globalThis.phase27bReceive(payload), {
				socket: connection.socket,
				message,
			})
		}
		async function transition(connection) {
			if (heldTabs.has(connection.tab)) return
			const endVersion = {
				querySet: connection.querySet,
				identity: connection.identity,
				ts: ts(++tick),
			}
			const startVersion = connection.version
			connection.version = endVersion
			await emit(connection, {
				type: 'Transition',
				startVersion,
				endVersion,
				modifications: [...connection.active].map((queryId) => ({
					type: 'QueryUpdated',
					queryId,
					value: [
						{
							_id: 'row',
							name: latest < 0 ? 'initial' : 'write-' + latest,
						},
					],
					logLines: [],
					journal: null,
				})),
			})
		}
		try {
			await context.route('https://sync.test/**', (route) =>
				route.fulfill({
					contentType: 'text/html',
					body: '<!doctype html><title>Phase27b shared IndexedDB</title>',
				}),
			)
			await context.exposeBinding('phase27bWire', (_source, { tab, socket, message }) => {
				const key = tab + ':' + socket
				let connection = connections.get(key)
				if (!connection) {
					connection = {
						tab,
						socket,
						active: new Set(),
						querySet: 0,
						identity: 0,
						version: { querySet: 0, identity: 0, ts: ts(0) },
					}
					connections.set(key, connection)
				}
				if (message.type === 'Connect') connection.sessionId = message.sessionId
				event('wire-send', {
					tab,
					socket,
					sessionId: connection.sessionId,
					message: message.type,
					requestId: message.requestId,
					index: message.args?.[0]?.index,
					envelope: message.args?.[0]?._sync,
				})
				later(async () => {
					if (message.type === 'Authenticate') {
						connection.identity = message.baseVersion + 1
						later(() => transition(connection))
					} else if (message.type === 'ModifyQuerySet') {
						connection.querySet = message.newVersion
						for (const change of message.modifications)
							if (change.type === 'Add') connection.active.add(change.queryId)
							else connection.active.delete(change.queryId)
						later(() => transition(connection))
					} else if (message.type === 'Mutation') {
						assert(connection.sessionId, 'native session must be known')
						const nativeKey = connection.sessionId + ':' + message.requestId
						let response = native.get(nativeKey)
						const { index, _sync: envelope } = message.args[0]
						if (!response) {
							const ledgerKey = envelope && 'viewer-A:' + envelope.clientId
							if (envelope && envelope.seq <= (ledger.get(ledgerKey) ?? 0)) {
								response = {
									success: false,
									result: 'Already applied',
									errorData: { _sync: 'already-applied', ...envelope },
								}
								event('ledger-duplicate', { index, tab, envelope })
							} else {
								response = {
									success: true,
									result: 'applied-' + index,
								}
								if (envelope) ledger.set(ledgerKey, envelope.seq)
								applications.push({
									index,
									sendingTab: tab,
									nativeKey,
									envelope,
									at: Date.now(),
								})
								latest = Math.max(latest, index)
								event('server-apply', {
									index,
									sendingTab: tab,
									nativeKey,
									envelope,
								})
							}
							native.set(nativeKey, response)
						} else event('native-duplicate', { index, tab, nativeKey })
						// Cut while write 6 is applied and its real native response is still in transit.
						if (index === 6 && !restartDone) {
							restartDone = true
							const targets =
								restart === 'writer' ? [2] : pages.map((_, i) => i + 1).filter((tab) => tab !== 2)
							event('restart-applied-outstanding', { index, targets })
							await Promise.all(
								targets.map((tab) =>
									pages[tab - 1]
										.evaluate(() => phase27b.restart())
										.then((result) => {
											if (!result) throw Error('restart helper unavailable')
										}),
								),
							)
						}
						later(async () => {
							// Peer query answers may arrive before the owning caller's result.
							for (const peer of connections.values()) if (peer.tab !== tab) await transition(peer)
							event('server-reply', {
								index,
								tab,
								nativeKey,
								response,
							})
							await emit(connection, {
								type: 'MutationResponse',
								requestId: message.requestId,
								...response,
								ts: ts(tick + 1),
								logLines: [],
							})
							await transition(connection)
						})
					}
				})
			})
			async function openTab(tab) {
				const page = await context.newPage()
				pages[tab - 1] = page
				page.on('pageerror', (error) => event('page-error', { tab, message: error.message }))
				await ready(page)
				await page.evaluate((options) => syncTest.multitabWriteBrowser(options), {
					...options,
					tab,
					name,
				})
				event('document-open', { tab })
			}
			const live = () =>
				until(
					async () =>
						(
							await Promise.all(
								pages.filter(Boolean).map((page) => page.evaluate(() => phase27b.state())),
							)
						).every((state) => state.canDeliver && state.status === 'live'),
					'all documents must confirm viewer',
				)
			if (lifecycle) await openTab(2)
			else for (let tab = 1; tab <= documents; tab++) await openTab(tab)
			await live()
			if (!lifecycle) {
				const started = Date.now()
				for (let index = 0; index < 14; index++) {
					await pause(Math.max(0, started + index * 800 - Date.now()))
					await pages[1].evaluate((index) => phase27b.issue(index), index)
				}
			} else if (lifecycle === 'owner-closes-applied') {
				await pages[1].evaluate(() => phase27b.issue(0))
				await until(
					() => applications.length === 1,
					'owner write must reach server before document closes',
				)
				departedWriter = await pages[1].evaluate(() => phase27b.snapshot())
				await pages[1].close()
				event('owner-document-closed-after-application')
				await openTab(1)
				await until(async () => {
					const peer = await pages[0].evaluate(() => phase27b.state())
					return options.prediction === false
						? !peer.canDeliver && peer.pauseReason === 'preparing' && peer.pending.some((entry) => entry.status === 'uncertain')
						: peer.canDeliver && peer.pendingCount === 0
				}, 'peer must recover applied owner write or explicitly hold unknown fallback')
			} else if (lifecycle === 'peer-opens') {
				await pages[1].evaluate(() => phase27b.issue(0))
				event('peer-opening-with-pending-writer', {
					writer: await pages[1].evaluate(() => phase27b.snapshot()),
				})
				await openTab(1)
				await live()
			} else {
				if (lifecycle === 'owner-confirming') {
					heldTabs.add(2)
					await pages[1].evaluate(() => phase27b.restart())
					await until(
						async () => !(await pages[1].evaluate(() => phase27b.state())).canDeliver,
						'writer must reconfirm',
					)
				} else {
					await pages[1].evaluate(() => phase27b.setOnline(false))
					await until(
						async () => !(await pages[1].evaluate(() => phase27b.state())).online,
						'writer must be offline',
					)
				}
				await pages[1].evaluate(() => phase27b.issue(0))
				await until(
					async () => (await pages[1].evaluate(() => phase27b.snapshot())).stored.length === 1,
					'offline/confirming write must store',
				)
				if (lifecycle === 'owner-detached') await pages[1].evaluate(() => phase27b.setScope(null))
				if (lifecycle !== 'owner-closes') {
					await openTab(1)
					await until(() => applications.length === 1, 'healthy peer must deliver while issuer cannot')
					event('peer-delivered-before-issuer-return', { lifecycle })
				}
				if (lifecycle === 'owner-closes') {
					departedWriter = await pages[1].evaluate(() => phase27b.snapshot())
					await pages[1].close()
					event('owner-document-closed')
					assert.equal(applications.length, 0, 'queued write has not applied before issuer departure')
					await openTab(1)
					await until(
						async () =>
							applications.length === 1 &&
							(await pages[0].evaluate(() => phase27b.state())).pendingCount === 0,
						'peer must recover after owner document closes',
					)
				} else if (lifecycle === 'owner-detached') {
					await pages[1].evaluate(() => phase27b.setScope('A'))
					await pages[1].evaluate(() => phase27b.setOnline(true))
				} else if (lifecycle === 'owner-confirming') {
					heldTabs.delete(2)
					for (const connection of connections.values())
						if (connection.tab === 2) await transition(connection)
				} else await pages[1].evaluate(() => phase27b.setOnline(true))
			}
			if (!departedWriter) {
				try {
					await until(
						async () =>
							(await pages[1].evaluate(() => phase27b.snapshot())).outcomes.length ===
							(lifecycle ? 1 : 14),
						'caller settlement timeout',
					)
				} catch (error) {
					event('settlement-timeout', { message: error.message })
				}
			}
			await pause(1500)
			observations.push({
				...options,
				name,
				applications,
				ledger: [...ledger],
				events,
				tabs: await Promise.all(
					pages.map((page) =>
						page.isClosed()
							? { ...departedWriter, documentClosed: true }
							: page.evaluate(() => phase27b.snapshot()),
					),
				),
			})
		} catch (error) {
			observations.push({
				...options,
				name,
				error: error.stack,
				applications,
				events,
				tabs: await Promise.all(
					pages.map((page) =>
						page.evaluate(() => globalThis.phase27b?.snapshot()).catch(() => null),
					),
				),
			})
		} finally {
			for (const timer of timers) clearTimeout(timer)
			await context.close()
		}
		const result = observations.find((row) => row.name === name)
		result.writes = Array.from({ length: lifecycle ? 1 : 14 }, (_, index) => ({
			index,
			issuingTab: 2,
			sendingTabs: [
				...new Set(
					result.events
						.filter(
							(event) =>
								event.type === 'wire-send' && event.message === 'Mutation' && event.index === index,
						)
						.map((event) => event.tab),
				),
			],
			applicationCount: result.applications.filter((entry) => entry.index === index).length,
			caller: result.tabs?.[1]?.outcomes.find((entry) => entry.index === index) ?? {
				status: 'pending',
			},
		}))
		saveEvidence(evidenceLabel, observations)
		console.log(
			'PHASE27B',
			JSON.stringify({
				...options,
				applied: result.applications.length,
				outcomes: result.tabs?.[1]?.outcomes,
				error: result.error,
			}),
		)
	}
	for (let first = 0; first < cases.length; first += 4)
		await Promise.all(cases.slice(first, first + 4).map(runCase))

	// Assert after preserving the complete matrix, including failures.
	for (const result of observations) {
		const label = JSON.stringify({
			sdk: result.sdk,
			documents: result.documents,
			serverLedger: result.serverLedger,
			restart: result.restart,
			lifecycle: result.lifecycle,
		})
		assert.equal(result.error, undefined, label)
		assert.equal(
			result.events.filter((event) => event.type === 'fixture-error' || event.type === 'page-error')
				.length,
			0,
			label + ' fixture errors',
		)
		if (result.lifecycle) {
			assert.equal(result.applications.length, 1, label + ' lifecycle applied once')
			if (result.lifecycle === 'owner-closes-applied') {
				assert.equal(result.applications[0].sendingTab, 2, label + ' original owner applied once')
				assert(result.tabs[1].documentClosed, label + ' original caller realm departed')
				assert.equal(
					result.tabs[1].outcomes.length,
					0,
					label + ' original caller has no fabricated result',
				)
				if (result.prediction === false) {
					assert(
						result.tabs[0].state.pending.some((entry) => entry.status === 'uncertain'),
						label + ' fallback unknown remains explicit',
					)
					assert.equal(result.tabs[0].state.canDeliver, false, label + ' uncertainty blocks delivery')
					assert.equal(result.tabs[0].state.pauseReason, 'preparing', label + ' blocked delivery is visible')
					assert.equal(
						result.events.filter(
							(event) => event.type === 'wire-send' && event.message === 'Mutation',
						).length,
						1,
						label + ' unknown fallback never resends',
					)
				} else assert.equal(result.tabs[0].state.pendingCount, 0, label + ' applied write recovers')
			} else if (result.lifecycle === 'owner-closes') {
				assert.equal(
					result.applications[0].sendingTab,
					1,
					label + ' peer recovery after document close',
				)
				assert(result.tabs[1].documentClosed, label + ' original caller realm departed')
			} else {
				if (result.lifecycle !== 'peer-opens') assert.equal(result.applications[0].sendingTab, 1, label + ' healthy peer delivers before issuer returns')
				assert.deepEqual(
					result.tabs[1].outcomes.map((outcome) => ({
						success: outcome.success,
						result: outcome.result,
					})),
					[{ success: true, result: 'applied-0' }],
					label + ' lifecycle caller result',
				)
			}
			if (result.lifecycle === 'peer-opens')
				assert.equal(
					result.events.find((event) => event.type === 'peer-opening-with-pending-writer').writer
						.outcomes.length,
					0,
					label + ' peer opens before caller settles',
				)
			continue
		}
		assert.equal(result.applications.length, 14, label + ' exactly fourteen applications')
		for (let index = 0; index < 14; index++)
			assert.equal(
				result.applications.filter((entry) => entry.index === index).length,
				1,
				label + ' write ' + index + ' applied exactly once',
			)
		const writer = result.tabs[1]
		assert.equal(writer.issued.length, 14, label)
		assert.equal(writer.outcomes.length, 14, label + ' every real caller settles')
		assert.deepEqual(
			writer.outcomes.filter((entry) => !entry.success),
			[],
			label + ' applied writes must resolve',
		)
		for (const outcome of writer.outcomes)
			assert.equal(outcome.result, 'applied-' + outcome.index, label + ' actual result')
		assert.equal(writer.stored.length, 7, label + ' seven stored kit writes')
		assert(
			writer.stored.every((entry) => entry.success),
			label + ' kit storage succeeds',
		)
		assert(
			result.events.some((event) => event.type === 'restart-applied-outstanding'),
			label + ' restart exercised',
		)
		assert(
			result.tabs.every((tab) => tab.state.pendingCount === 0 && tab.state.canDeliver),
			label + ' all queues drain',
		)
	}
	return true
}

export async function multitabLifecycleChecks(options) {
	// One cell per lifecycle; SDK and ledger mode rotate so each value appears.
	const cases = [
		['peer-opens', 'simple', false],
		['owner-closes', 'react', true],
		['owner-offline', 'simple', true],
		['owner-confirming', 'react', false],
		['owner-detached', 'react', true],
	].map(([lifecycle, sdk, serverLedger]) => ({ sdk, documents: 2, serverLedger, restart: 'none', lifecycle }))
	return multitabWriteChecks({ ...options, cases, evidenceLabel: 'phase27b-lifecycle' })
}

export async function multitabClosedAppliedChecks(options) {
	// One cell per outcome path (ledger result, prediction fallback, explicit unknown).
	const cases = [
		{ sdk: 'simple', serverLedger: true, prediction: true },
		{ sdk: 'react', serverLedger: false, prediction: true },
		{ sdk: 'simple', serverLedger: false, prediction: false },
	].map((mode) => ({ documents: 2, restart: 'none', lifecycle: 'owner-closes-applied', ...mode }))
	return multitabWriteChecks({ ...options, cases, evidenceLabel: 'phase27b-applied-owner-close' })
}
