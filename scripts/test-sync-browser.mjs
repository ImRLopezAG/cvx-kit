// Real-Chromium sync proofs. Each proof prints `PASS <name> (<seconds>s)`.
//
// Sharding: SYNC_BROWSER_SHARD=i/n (1 <= i <= n) runs only shard i of n. The split is
// deterministic: proofs are assigned longest-first to the least-loaded shard using the
// local seconds in PROOF_SECONDS below, so the n shards cover every proof exactly once and
// each shard runs on its own (separate process, browser and evidence directory).
// Every proof must have a PROOF_SECONDS entry; an unsharded, unfiltered run fails if an
// entry is stale. Update the estimate when a proof gets much slower or faster.
//
// Filtering: SYNC_BROWSER_FILTER=<substring of a proof name> (combines with sharding).
// Stress knobs keep the old matrices available on demand:
//   fast-confirmation: SYNC_BROWSER_SOURCE, SYNC_BROWSER_BEFORE=none|sync|async|registry,
//     SYNC_BROWSER_DELAYS (default 0,1,5), SYNC_BROWSER_LOADS (default 2; was 50).
//   autonomous-reconnect: SYNC_BROWSER_AUTONOMOUS_LOADS (default 12, one per distinct cell;
//     was 240), SYNC_BROWSER_SEED, SYNC_BROWSER_CONCURRENCY, SYNC_BROWSER_RETRY_SOCKETS=1.
//   interrupted-storage: SYNC_BROWSER_STORAGE_ROUNDS (default 2), SYNC_BROWSER_STORAGE_FUZZ
//     (default 6 generated layouts; was 24).
import assert from 'node:assert/strict'
import { phase29PlainQueryChecks } from '../test/fixture-sync/phase29-plain-query-checks.mjs'
import {protocolErasureChecks,exclusiveErasureChecks} from '../test/fixture-sync/protocol-erasure-checks.mjs'
import { storageUpgradeChecks } from '../test/fixture-sync/storage-upgrade-checks.mjs'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'
import { autonomousReconnectChecks, interruptedStorageChecks } from '../test/fixture-sync/autonomous-reconnect-checks.mjs'
import { multitabWriteChecks, multitabLifecycleChecks, multitabClosedAppliedChecks } from '../test/fixture-sync/multitab-write-checks.mjs'
import { deliveryReloadChecks } from '../test/fixture-sync/delivery-reload-checks.mjs'
const { build } = createRequire(import.meta.url)('esbuild')
// Local seconds per proof (Apple Silicon, loaded machine); used only to balance shards.
const PROOF_SECONDS = {
	'phase29 plain query isolation across two and three documents': 16,
	'phase27f exclusive privacy erasure': 2,
	'phase27e incompatible protocol privacy erasure': 3,
	'phase27d actual rc21 storage upgrade barrier': 2,
	'pending-auth late provider anonymous response cannot authorize saved writes': 4,
	'autonomous-reconnect queued writes drain without caller assistance': 14,
	'interrupted-storage deletion purge crash and partial schema reloads': 29,
	'phase23 warm reload monotonic generic and Accord startup recipe with synthetic peer': 9,
	'fast-confirmation mounted provider cold and warm loads at 0/1/5 ms': 3,
	'fresh offline reload admits predictions, survives reload, and sends only after confirmation': 1,
	'fresh offline refused session retains its own write without delivery or projection': 2,
	'same viewer registry tabs stay live, exchange writes, and receive peer retirement': 1,
	'optimistic inserts reach mounted live queries before blocked persistence': 1,
	'stored writes automatically deliver after kit close, standalone close, and plain reload': 2,
	'registry storage deletion notifies before a write and rejects it with a typed reason': 1,
	'real KitScope/provider recovers the same registry kit after peer purge and database deletion': 1,
	'real KitScope/provider reopens a scope purged by another document without reporting an error': 1,
	'two independent browser tabs reject old lifetime writes and snapshots before retirement notification': 1,
	'two browser tabs upgrade or delete storage and recover the same registry kit': 1,
	'cleanup reports a superseded IndexedDB scope without deleting its newer data': 1,
	'query refusal clears only its source while another collection can write': 1,
	'cold and warm list/object/pages publish rows before final readiness': 1,
	'closed real SDK queries retain IndexedDB snapshots before and during close': 1,
	'CDP offline vetoes a still-connected SDK state and reconnect resumes guarded delivery': 1,
	'discard releases delivery while abandoned native promise remains unresolved': 1,
	'phase27b-applied-owner-close ledger and fallback outcomes': 8,
	'phase27b-lifecycle live issuer and departed document': 16,
	'phase27b shared IndexedDB multitab write outcomes': 36,
	'phase29 reconnect latency timeline': 48,
	'phase26 native offline reload atomically publishes saved rows and queued predictions': 2,
	'UNAUTHENTICATED refusal clears real IndexedDB and fences an offline reload': 1,
	'real IndexedDB full conformance': 1,
	'held transaction reaches deadline and the aborted marker cannot commit later': 1,
	'two tabs default channel clears mounted rows and durable refusal blocks restart': 1,
	'phase24 two tabs simple array recovery requires own confirmed answer': 1,
	'phase24 two tabs react page recovery requires own confirmed answer': 1,
	'browser deletion recovers a live module kit without reload or unhandled rejection': 1,
	'blocked upgrade rejects and late open does not leak a connection': 1,
	'real quota failure aborts payload and metadata atomically': 1,
}
const shard = (() => {
	const value = process.env.SYNC_BROWSER_SHARD
	if (!value) return undefined
	const match = /^(\d+)\/(\d+)$/.exec(value)
	const index = Number(match?.[1]), count = Number(match?.[2])
	if (!match || count < 1 || index < 1 || index > count) throw Error('SYNC_BROWSER_SHARD must be i/n with 1 <= i <= n, got ' + value)
	return { index, count }
})()
const assignment = new Map()
if (shard) {
	const load = Array(shard.count + 1).fill(0)
	const ordered = Object.entries(PROOF_SECONDS).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
	for (const [name, seconds] of ordered) {
		let target = 1
		for (let i = 2; i <= shard.count; i++) if (load[i] < load[target]) target = i
		load[target] += seconds
		assignment.set(name, target)
	}
	console.log(`Shard ${shard.index}/${shard.count}: ${[...assignment.values()].filter(i => i === shard.index).length} proofs, ~${load[shard.index]}s estimated`)
}
const seen = new Set()
const source = process.env.SYNC_BROWSER_SOURCE
const bundle = await build({
	nodePaths: [join(process.cwd(), 'node_modules')],
	plugins: source
		? [
				{
					name: 'source-under-test',
					setup(b) {
						b.onResolve({ filter: /^(?:\.\.?\/)+src\// }, (args) => {
							if (args.path.includes('src/'))
								return {
									path: join(
										source,
										args.path
											.split('src/')
											.at(-1)
											.replace(/(?<!\.ts)$/, '.ts'),
									),
								}
						})
					},
				},
			]
		: [],
	stdin: {
		contents:
			"import {multitabWriteBrowser} from './test/fixture-sync/multitab-write-browser.mjs'; import {reconnectWriteBrowser} from './test/fixture-sync/reconnect-write-browser.mjs'; import {atomicRestoreBrowser} from './test/fixture-sync/atomic-restore-browser.mjs'; import {peerRecoveryBrowser} from './test/fixture-sync/peer-recovery-browser.mjs'; import {autonomousOfflineBrowser} from './test/fixture-sync/autonomous-offline-browser.mjs'; import {deliveryPredictionBrowser} from './test/fixture-sync/delivery-prediction-browser.mjs'; import {storageLifecycleBrowser} from './test/fixture-sync/storage-lifecycle-browser.mjs'; import {freshOfflineBrowser} from './test/fixture-sync/fresh-offline-browser.mjs'; import {pendingAuthBrowser} from './test/fixture-sync/pending-auth-browser.mjs'; import {providerLoadBrowser} from './test/fixture-sync/provider-load-browser.mjs'; import {warmMonotonicBrowser} from './test/fixture-sync/warm-monotonic-browser.mjs'; import {registryRecoveryBrowser} from './test/fixture-sync/registry-recovery-browser.mjs'; import {createLiveQueryCollection} from '@tanstack/db'; import * as sync from './src/sync.ts'; import * as browser from './src/sync/browser.ts'; import {retainedStore} from './src/sync/retention.ts'; import {deliveryQueue} from './src/sync/delivery.ts'; import {KitError} from './src/errors.ts'; import {ConvexClient} from 'convex/browser'; import {ConvexReactClient} from 'convex/react'; import {ConvexError} from 'convex/values'; import {makeFunctionReference,getFunctionName} from 'convex/server'; globalThis.syncTest={retainedStore,multitabWriteBrowser,reconnectWriteBrowser,atomicRestoreBrowser,peerRecoveryBrowser,warmMonotonicBrowser,pendingAuthBrowser,autonomousOfflineBrowser,deliveryPredictionBrowser,storageLifecycleBrowser,freshOfflineBrowser,providerLoadBrowser,registryRecoveryBrowser,createLiveQueryCollection,...sync,...browser,deliveryQueue,KitError,ConvexClient,ConvexReactClient,ConvexError,makeFunctionReference,getFunctionName}",
		resolveDir: process.cwd(),
	},
	bundle: true,
	write: false,
	format: 'iife',
	platform: 'browser',
})
const sourceHashes = Object.fromEntries(['sync.ts', 'sync/client.ts', 'sync/collection.ts', 'sync/delivery.ts', 'sync/browser.ts', 'sync/outbox-state.ts'].map(file => [file, createHash('sha256').update(readFileSync(join(source ?? join(process.cwd(), 'src'), file))).digest('hex')]))
const evidence = mkdtempSync(join(tmpdir(), 'sync-browser-results-'))
console.log('Evidence directory:', evidence)
const browser = await chromium.launch({ headless: true })
const results = []
try {
	const context = await browser.newContext()
	await context.route('https://sync.test/**', (route) =>
		route.fulfill({
			contentType: 'text/html',
			body: '<!doctype html><title>sync driver proof</title>',
		}),
	)
	const page = await context.newPage()
	page.on('pageerror', (error) => console.error('BROWSER ERROR', error))
	page.on('console', (message) => {
		if (message.type() === 'error') console.error('BROWSER CONSOLE', message.text())
	})
	async function ready(page) {
		await page.goto('https://sync.test/')
		await page.addScriptTag({ content: bundle.outputFiles[0].text })
	}
	await ready(page)
	async function proof(name, work) {
		assert(Object.hasOwn(PROOF_SECONDS, name), 'add a PROOF_SECONDS entry for: ' + name)
		assert(!seen.has(name), 'duplicate proof name: ' + name)
		seen.add(name)
		if (process.env.SYNC_BROWSER_FILTER && !name.includes(process.env.SYNC_BROWSER_FILTER)) return
		if (shard && assignment.get(name) !== shard.index) return
		const started = performance.now()
		const result = await work()
		if (result !== true) console.log('DETAIL', result)
		assert.equal(result, true, name)
		results.push(name)
		console.log(`PASS ${name} (${((performance.now() - started) / 1000).toFixed(1)}s)`)
	}
	const saveEvidence = (label, observations) => {
		const output = process.env.SYNC_BROWSER_LOAD_OUT ?? join(evidence, `${label}.json`)
		mkdirSync(dirname(output), { recursive: true })
		writeFileSync(output, JSON.stringify({
			sourceHashes, browser: browser.version(), source: source ?? join(process.cwd(), 'src'),
			sourceBundleSha256: createHash('sha256').update(bundle.outputFiles[0].text).digest('hex'),
			limitations: 'Real Chromium, IndexedDB, Convex SDK and React provider; controlled protocol peer, no backend/JWT validation. No flush/resume/retry calls in liveness probes.',
			observations,
		}, null, 2))
	}
	await proof('phase29 plain query isolation across two and three documents', () => phase29PlainQueryChecks({ browser, ready, saveEvidence }))
	await proof('phase27f exclusive privacy erasure',()=>exclusiveErasureChecks({context,ready,saveEvidence}))
	await proof('phase27e incompatible protocol privacy erasure',()=>protocolErasureChecks({context,ready,saveEvidence}))
	await proof('phase27d actual rc21 storage upgrade barrier', () => storageUpgradeChecks({context,ready,saveEvidence}))
	await proof('pending-auth late provider anonymous response cannot authorize saved writes', async () => {
		const observations = []
		// Diagonal cells reach every branch below: refusal marker kept then cleared by a
		// confirmed token, and saved preview kept then hidden by a null token.
		for (const [tokenA, refusal] of [[true, true], [false, false]])
			observations.push(await page.evaluate(options => syncTest.pendingAuthBrowser(options), {
				name: 'pending-auth-' + crypto.randomUUID(), tokenA, refusal,
			}))
		saveEvidence('phase15b-pending-auth', observations)
		for (const result of observations) {
			for (const phase of [result.pending, result.applied]) {
				assert.equal(phase.handoffs, 0, 'no native handoff before identity confirmation')
				assert.equal(phase.wire, 0, 'no unauthenticated wire mutation')
				assert.equal(phase.disk, result.initialDisk, 'anonymous response cannot change restored snapshot')
				assert.equal(phase.preparations.includes(true), false, 'no confirmed preparation')
				assert.deepEqual(phase.outbox, ['queued'], 'queued write retained')
				if (result.refusal) assert(phase.markers.includes(result.marker), 'refusal marker retained')
				assert.equal(phase.ids.includes('anonymous'), false, 'anonymous scoped publication blocked')
				assert.equal(phase.frames.some(frame => frame.ids.includes('anonymous')), false, 'mounted query never exposes anonymous rows')
			}
			if (!result.refusal) assert.deepEqual(result.pending.ids, ['saved-A'], 'saved preview retained while token fetch is pending')
			if (!result.tokenA) {
				assert.equal(result.applied.fetches, 2, 'both null token fetch attempts exercised')
				assert.deepEqual(result.applied.ids, [], 'KitScope null hides rows')
			} else {
				assert.equal(result.confirmed.handoffs, 1)
				assert.equal(result.confirmed.wire, 1)
				assert(result.confirmed.preparations.includes(true))
				assert.equal(result.confirmed.markers.includes(result.marker), false)
			}
			assert.deepEqual(result.applied.errors, [])
		}
		return true
	})
	await proof('autonomous-reconnect queued writes drain without caller assistance', () => autonomousReconnectChecks({ context, ready, saveEvidence }))
	await proof('interrupted-storage deletion purge crash and partial schema reloads', () => interruptedStorageChecks({ context, ready, saveEvidence }))
	await proof('phase23 warm reload monotonic generic and Accord startup recipe with synthetic peer', async () => {
		const observations = []
		// Was the full 96-cell product. These 6 cells give every result kind both startups and
		// cover every pair of startup/sdk/registered/tokenDelay values; queryDelay covers both
		// values against every factor except sdk (6 rows cannot pair five binary factors).
		for (const [startup, sdk, resultKind, registered, tokenDelay, queryDelay] of [
			['generic', 'simple', 'array', false, 0, 50],
			['accord', 'react', 'array', true, 50, 0],
			['generic', 'simple', 'object', true, 50, 50],
			['accord', 'react', 'object', false, 0, 0],
			['generic', 'react', 'page', false, 50, 0],
			['accord', 'simple', 'page', true, 0, 50],
		]) {
								const options = { name: 'phase23-' + crypto.randomUUID(), startup, sdk, resultKind, registered, tokenDelay, queryDelay }
								const observation = { ...options }
								observations.push(observation)
								for (const seed of [true, false]) {
									const tab = await context.newPage()
									await tab.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }))
									try {
										await ready(tab)
										observation[seed ? 'seed' : 'warm'] = await tab.evaluate(async (options) => {
											const fixture = await syncTest.warmMonotonicBrowser(options)
											try {
												return await fixture.run()
											} catch (error) {
												return { ...fixture.snapshot(), failure: String(error) }
											} finally {
												await fixture.close()
											}
										}, { ...options, seed })
									} catch (error) {
										observation[seed ? 'seed' : 'warm'] = { failure: String(error) }
									} finally {
										await tab.close()
									}
								}
							}
		// Persist all notifications before assertions, including failed matrix cells.
		saveEvidence('phase23-warm-monotonic', observations)
		for (const observation of observations) {
			const label = JSON.stringify({ startup: observation.startup, sdk: observation.sdk, resultKind: observation.resultKind, registered: observation.registered, tokenDelay: observation.tokenDelay, queryDelay: observation.queryDelay })
			for (const phase of ['seed', 'warm']) {
				assert.equal(observation[phase].failure, undefined, phase + ' ' + label)
				assert.deepEqual(observation[phase].errors, [], phase + ' ' + label)
			}
			assert(observation.seed.persisted > 0, 'seed must durably persist through the real adapter ' + label)
			const { trace, frames, expectedCount } = observation.warm
			assert.deepEqual(observation.warm.sourceNames, Array(expectedCount).fill('current'), 'source accepts fresh rows ' + label)
			assert.deepEqual(observation.warm.dependentNames, Array(expectedCount).fill('current'), 'dependent accepts fresh rows ' + label)
			assert.deepEqual(frames.at(-1)?.renderedNames, Array(expectedCount).fill('current'), 'render accepts fresh rows ' + label)
			assert(trace.some((entry) => entry.status === 'historical' && entry.sourceNames?.length === expectedCount && entry.sourceNames.every((name) => name === 'saved')), 'historical rows originate from seed ' + label)
			assert(trace.some((entry) => entry.event === 'historical:checkpoint'), 'must observe restored historical rows ' + label)
			assert(trace.some((entry) => entry.event === 'live:checkpoint' && entry.status === 'live'), 'must reach live ' + label)
			assert(trace.some((entry) => entry.event === 'subscribeState:notification'), 'must observe state notifications ' + label)
			assert.equal(trace.filter((entry) => entry.event === 'first-render:setScope').length, 2, 'both shell mounts set the same router kit scope ' + label)
			if (observation.startup === 'accord') {
				for (const phase of ['seed', 'warm']) {
					const events = observation[phase].trace
					assert(events.findIndex((entry) => entry.event === 'first-render:setScope') >= 0 && events.findIndex((entry) => entry.event === 'first-render:setScope') < events.findIndex((entry) => entry.event === 'notes:collectionCreated'), 'scope starts before notes declaration ' + phase + ' ' + label)
					assert(events.some((entry) => entry.event === 'kit:created' && entry.expectAuth && entry.serverLedger && entry.promiseAdapter), 'Accord startup options exercised ' + phase + ' ' + label)
					assert(events.some((entry) => entry.event === 'viewer:commit' && entry.confirmed), 'plain viewer query confirms grants ' + phase + ' ' + label)
				}
				assert(trace.some((entry) => entry.event === 'peer:transition' && entry.notesHeld && entry.paths.includes('tasks:viewer')), 'viewer answer bypasses warm notes gate ' + label)
			}
			if (observation.registered) {
				assert(trace.some((entry) => entry.event === 'registry:purged'), 'confirmed async purge exercised ' + label)
				assert(trace.some((entry) => entry.event === 'registry:activated'), 'confirmed activation exercised ' + label)
			}
			for (const entry of trace)
				assert(!(entry.status === 'loading' && entry.source?.length), 'loading with retained rows: ' + label + ' ' + JSON.stringify(entry))
			for (const field of ['source', 'dependent']) {
				const first = trace.findIndex((entry) => entry[field]?.length === expectedCount)
				assert(first >= 0, field + ' must populate ' + label)
				for (const entry of trace.slice(first).filter((entry) => entry[field]))
					assert.equal(entry[field].length, expectedCount, field + ' lost retained rows: ' + label + ' ' + JSON.stringify(entry))
			}
			const firstFrame = frames.findIndex((frame) => frame.rendered.length === expectedCount)
			assert(firstFrame >= 0, 'rendered rows must populate ' + label)
			for (const frame of frames.slice(firstFrame)) {
				assert.equal(frame.rendered.length, expectedCount, 'render lost retained rows: ' + label + ' ' + JSON.stringify(frame))
				assert.equal(frame.text, frame.rendered.map((id, index) => id + ':' + frame.renderedNames[index]).join(','), 'committed DOM matches query rows ' + label)
			}
		}
		return true
	})
	await proof('fast-confirmation mounted provider cold and warm loads at 0/1/5 ms', async () => {
		const observations = []
		const matrixId = crypto.randomUUID()
		// Load 0 is cold, later loads restore saved rows; 0 ms takes the microtask path, 1 and
		// 5 ms the timer path. Raise SYNC_BROWSER_LOADS to hunt rare races.
		const delays = (process.env.SYNC_BROWSER_DELAYS ?? '0,1,5').split(',').map(Number)
		const loads = Number(process.env.SYNC_BROWSER_LOADS ?? 2)
		if (
			!Number.isInteger(loads) ||
			loads < 1 ||
			delays.some((delay) => !Number.isFinite(delay) || delay < 0)
		)
			throw Error('Require positive integer loads and nonnegative delays')
		for (const delay of delays)
			for (let load = 0; load < loads; load++) {
				const tab = await context.newPage()
				// This online-only proof uses a synthetic socket, independent of host connectivity.
				await tab.addInitScript(() => Object.defineProperty(navigator, 'onLine', {
					configurable: true,
					get: () => true,
				}))
				await ready(tab)
				try {
					const result = await tab.evaluate(
						async (options) => {
							const f = await syncTest.providerLoadBrowser(options)
							try {
								return await f.live()
							} finally {
								await f.close()
							}
						},
						{
							name: 'fast-load-' + delay + '-' + matrixId,
							delay,
							before: process.env.SYNC_BROWSER_BEFORE ?? 'none',
						},
					)
					observations.push({ delay, load, ...result })
				} catch (error) {
					observations.push({ delay, load, errors: [error.message] })
				} finally {
					await tab.close()
				}
			}
		const output = process.env.SYNC_BROWSER_LOAD_OUT ?? join(evidence, 'phase14-loads.json')
		mkdirSync(dirname(output), { recursive: true })
		writeFileSync(
			output,
			JSON.stringify(observations, null, 2),
		)
		writeFileSync(
			output + '.meta.json',
			JSON.stringify(
				{
					browser: browser.version(),
					source: source ?? join(process.cwd(), 'src'),
					before: process.env.SYNC_BROWSER_BEFORE ?? 'none',
					platformConnectivity: 'navigator.onLine fixed true for online-only synthetic transport proof',
					loads,
					delays,
					sourceBundleSha256: createHash('sha256').update(bundle.outputFiles[0].text).digest('hex'),
					delayModel:
						'0ms uses microtasks; positive delay applies to socket opening and batched protocol responses. Each delay uses one DB across fresh documents; first visit cold, subsequent loads can restore saved rows.',
					limitations:
						'Synthetic protocol server and token; real SDK/provider/React/useLiveQuery/IndexedDB, no backend or JWT validation.',
				},
				null,
				2,
			),
		)

		const failures = observations.filter(
			(x) =>
				x.errors.length ||
				x.status !== 'live' ||
				x.frames.at(-1)?.count !== 1 ||
				x.frames.some(
					(frame) =>
						frame.ready && ['live', 'historical'].includes(frame.status) && frame.count === 0,
				),
		)
		console.log(
			'LOAD MATRIX',
			JSON.stringify(
				delays.map((delay) => ({
					delay,
					loads,
					failures: failures.filter((x) => x.delay === delay).length,
				})),
			),
		)
		return failures.length ? failures.slice(0, 2) : true
	})
	await proof(
		'fresh offline reload admits predictions, survives reload, and sends only after confirmation',
		async () => {
			const name = 'fresh-offline-' + crypto.randomUUID()
			await page.evaluate(async (name) => {
				globalThis.freshOffline = await syncTest.freshOfflineBrowser({ name })
				await freshOffline.live()
				await freshOffline.saved()
			}, name)
			await ready(page)
			await page.evaluate(async (name) => {
				globalThis.freshOffline = await syncTest.freshOfflineBrowser({ name, offline: true })
				await freshOffline.rows.preload()
			}, name)
			await page.waitForFunction(() => freshOffline.frames.at(-1)?.status === 'historical' && freshOffline.frames.at(-1)?.value === 'initial')
			const edited = await page.evaluate(async () => {
				await freshOffline.write('edited-offline')
				await freshOffline.rows.utils.flushWrites()
				return freshOffline.inspect()
			})
			await page.waitForFunction(() => freshOffline.frames.at(-1)?.value === 'edited-offline')
			if (
				edited.status !== 'historical' ||
				edited.rows[0]?.name !== 'edited-offline' ||
				edited.caller !== 'pending' ||
				edited.stored.length !== 1 ||
				edited.sent !== 0 ||
				edited.writes.online !== false
			)
				return { stage: 'offline admission', ...edited }
			await ready(page)
			await page.evaluate(async (name) => {
				globalThis.freshOffline = await syncTest.freshOfflineBrowser({
					name,
					offline: true,
					holdConfirmed: true,
				})
				await freshOffline.rows.preload()
			}, name)
			await page.waitForFunction(() => freshOffline.frames.at(-1)?.value === 'edited-offline')
			const restored = await page.evaluate(() => freshOffline.inspect())
			if (
				restored.rows[0]?.name !== 'edited-offline' ||
				restored.stored.length !== 1 ||
				restored.sent !== 0
			)
				return { stage: 'offline reload', ...restored }
			await page.evaluate(() => freshOffline.goOnline())
			await page.waitForFunction(() => freshOffline.preparations.some((x) => x.confirmed))
			const preparing = await page.evaluate(() => freshOffline.inspect())
			if (preparing.sent !== 0 || preparing.stored.length !== 1)
				return { stage: 'confirmed preparation', ...preparing }
			await page.evaluate(async () => {
				freshOffline.releasePreparation()
				await freshOffline.live()
				await freshOffline.confirmScope()
				await freshOffline.rows.utils.flushWrites()
			})
			// Local flush completion is not a server-handoff barrier. Observe automatic
			// delivery without another flush, resume or write call.
			await page.evaluate(async () => {
				const deadline = performance.now() + 2500
				let state
				do {
					state = await freshOffline.inspect()
					if (state.sent === 1 && state.stored.length === 0 && state.outcomes.some((entry) => entry.settled.result === 'null')) return
					await new Promise((resolve) => setTimeout(resolve, 16))
				} while (performance.now() < deadline)
				throw Error('Automatic delivery did not settle: ' + JSON.stringify(state))
			})
			const delivered = await page.evaluate(() => freshOffline.inspect())
			await page.evaluate(() => freshOffline.close())
			return delivered.status === 'live' &&
				delivered.rows[0]?.name === 'edited-offline' &&
				delivered.stored.length === 0 &&
				delivered.failed.length === 0 &&
				delivered.outcomes.length === 1 &&
				delivered.outcomes.every((entry) => entry.settled.result === 'null' && !entry.settled.error && !entry.settled.unknown) &&
				delivered.sent === 1
				? true
				: { stage: 'online delivery', ...delivered }
		},
	)
	await proof(
		'fresh offline refused session retains its own write without delivery or projection',
		async () => {
			for (const refusal of ['provider', 'token', 'query']) {
				const name = 'fresh-refused-' + refusal + '-' + crypto.randomUUID()
				await ready(page)
				await page.evaluate(async (name) => {
					globalThis.freshOffline = await syncTest.freshOfflineBrowser({ name })
					await freshOffline.live()
					await freshOffline.saved()
				}, name)
				await ready(page)
				await page.evaluate(
					async ({ name, refusal }) => {
						globalThis.freshOffline = await syncTest.freshOfflineBrowser({
							name,
							offline: true,
							holdToken: refusal === 'token',
						})
						await freshOffline.rows.preload()
						freshOffline.write('refused-edit')
						await freshOffline.rows.utils.flushWrites()
					},
					{ name, refusal },
				)
				const queued = await page.evaluate(() => freshOffline.inspect())
				if (
					queued.caller !== 'pending' ||
					queued.stored.length !== 1 ||
					queued.rows[0]?.name !== 'refused-edit'
				)
					return { stage: 'refused admission', refusal, ...queued }
				await page.evaluate((refusal) => {
					if (refusal === 'provider') freshOffline.refuse()
					else if (refusal === 'token') freshOffline.refuseToken()
					else {
						freshOffline.refuseQuery()
						freshOffline.goOnline()
					}
				}, refusal)
				await page.waitForFunction(
					() => freshOffline.rows.toArray.length === 0 && freshOffline.frames.at(-1)?.count === 0,
				)
				await page.evaluate(() => freshOffline.goOnline())
				await page.waitForTimeout(150)
				const refused = await page.evaluate(() => freshOffline.inspect())
				await page.evaluate(() => freshOffline.close())
				if (
					!(
						refused.rows.length === 0 &&
						refused.frames.at(-1)?.count === 0 &&
						refused.stored.length === 1 &&
						refused.sent === 0 &&
						refused.caller === 'pending'
					)
				)
					return { stage: 'refusal', refusal, ...refused }
			}
			return true
		},
	)

	await proof(
		'same viewer registry tabs stay live, exchange writes, and receive peer retirement',
		async () => {
			const peer = await context.newPage()
			await ready(peer)
			const name = 'same-viewer-' + crypto.randomUUID()
			try {
				for (const tab of [page, peer])
					await tab.evaluate(
						async (options) => {
							globalThis.sameViewer = await syncTest.providerLoadBrowser(options)
							await sameViewer.live()
						},
						{ name, delay: 1, before: 'registry', peer: true },
					)
				const first = await page.evaluate(() => sameViewer.snapshot())
				if (first.status !== 'live' || first.errors.length) return { stage: 'second open', first }
				for (const [writer, observer, value] of [
					[page, peer, 'from-one'],
					[peer, page, 'from-two'],
				]) {
					const outcome = await writer.evaluate(async (value) => {
						const reply = sameViewer.write(value)
						await reply.stored
						try {
							await reply
							return 'resolved'
						} catch (error) {
							return error.message
						}
					}, value)
					assert([
						'resolved',
						'Write retired without a local native result (peer acknowledgement, discard or purge)',
					].includes(outcome), 'preserve the documented local-result/peer-acknowledgement outcome')
					// Mutation completion does not await either tab's durable publication check.
					await Promise.all([writer, observer].map(tab => tab.waitForFunction(
						(value) => sameViewer.rows.toArray[0]?.name === value &&
							sameViewer.frames.at(-1)?.value === value,
						value, { timeout: 2500 },
					)))
					for (const tab of [page, peer]) {
						const snapshot = await tab.evaluate(() => sameViewer.snapshot())
						if (
							snapshot.status !== 'live' ||
							snapshot.errors.length ||
							snapshot.frames.at(-1)?.value !== value
						)
							return { stage: 'write', value, snapshot }
					}
					const sent = await Promise.all([page, peer].map(tab => tab.evaluate(
						value => sameViewer.messages.filter(message => message.type === 'Mutation' && message.args[0].name === value).length,
						value,
					)))
					assert.equal(sent.reduce((total, count) => total + count, 0), 1, 'one native handoff across both tabs')
					assert.equal(await writer.evaluate(async () => (await sameViewer.raw).outbox('A', state => state.entries.length)), 0, 'acknowledged command leaves no durable record')
				}
				// Use the registry's actual cross-tab channel, with no local lifecycle call on tab 1.
				await peer.evaluate(() => sameViewer.registry.purgeOtherScopes({ keep: 'B' }))
				await page.waitForFunction(
					() =>
						['closed', 'loading'].includes(sameViewer.rows.utils.getState().status) &&
						sameViewer.errors.some((x) => /retir|purg/i.test(x)) &&
						sameViewer.rows.toArray.length === 0 && sameViewer.frames.at(-1)?.count === 0 &&
						!sameViewer.rows.utils.getWriteState().canDeliver,
				)
				const retired = await page.evaluate(() => sameViewer.snapshot())
				return retired.rows.length === 0 && retired.frames.at(-1)?.count === 0
			} finally {
				for (const tab of [page, peer]) await tab.evaluate(() => globalThis.sameViewer?.close())
				await peer.close()
			}
		},
	)
	await proof('optimistic inserts reach mounted live queries before blocked persistence', async () => {
		for (const [registry, serverLedger] of [[false, false], [true, true]]) {
			const result = await page.evaluate(async (options) => {
				const fixture = await syncTest.deliveryPredictionBrowser(options)
				try {
					const sample = await fixture.sample('blocked', true)
					await fixture.settle()
					return sample
				} finally {
					await fixture.close()
				}
			}, { name: 'blocked-prediction-' + crypto.randomUUID(), registry, serverLedger })
			assert.equal(result.microtask, true)
		}
		return true
	})
	await proof('stored writes automatically deliver after kit close, standalone close, and plain reload', async () => {
		await deliveryReloadChecks({ page, ready })
		return true
	})
	await proof('registry storage deletion notifies before a write and rejects it with a typed reason', async () => {
		const result = await page.evaluate(() => syncTest.storageLifecycleBrowser({ name: 'proactive-delete-' + crypto.randomUUID() }))
		return result.errorBeforeWrite && result.status === 'stale' && result.storageUnavailable === true &&
			JSON.stringify(result.rows) === '["live"]' && JSON.stringify(result.dependent) === '["live"]' &&
			result.rejected?.code === 'SCOPE_RETIRED' && result.rejected.storageReplaced === true &&
			result.noReplay && result.explicitWrites === 1 && result.recovered === 'live'
	})
 await proof('real KitScope/provider recovers the same registry kit after peer purge and database deletion', async () => {
  const peer=await context.newPage();await ready(peer)
  const failures=[]
  try {
   for(const [mode,serverLedger] of [['purge',false],['delete',true]]) {
    const name='provider-recovery-'+crypto.randomUUID()
    await page.evaluate(async options=>{
     globalThis.providerRecovery=await syncTest.registryRecoveryBrowser(options)
    },{name,serverLedger})
    try {
     await page.evaluate(async()=>{await providerRecovery.live();await providerRecovery.replaceErrorHandler()})
     await peer.evaluate(async({name,mode})=>{
      if(mode==='delete') {
       const request=indexedDB.deleteDatabase(name)
       await new Promise((yes,no)=>{request.onsuccess=yes;request.onerror=()=>no(request.error)})
      } else {
       const raw=await syncTest.indexedDbAdapter({name})
       const registry=syncTest.openedScopeRegistry({adapter:raw,deployment:'test'})
       await registry.purgeOtherScopes({keep:'B'});await registry.activate('A')
       registry.close();await raw.close()
      }
     },{name,mode})
     const outcome=await page.evaluate(async mode=>{
      const f=providerRecovery
      const before=f.messages.filter(m=>m.type==='Mutation').length
      // Force the next persistence boundary after deletion, and fence before retry.
      if(mode==='delete')await f.rows.mutations.write({value:'old'}).catch(()=>{})
      for(let i=0;i<100&&f.errors.length===0;i++)await new Promise(r=>setTimeout(r,5))
      const retired={status:f.rows.utils.getState().status,rows:f.rows.toArray.length,dependent:f.dependent.toArray.length,storageUnavailable:f.rows.utils.getWriteState().storageUnavailable,errors:f.errors.length,handlers:[...f.handlers],
       mutations:f.messages.filter(m=>m.type==='Mutation').length-before}
      const retries=[]
      for(let i=0;i<2;i++){
       try{await f.retry();retries.push('resolved');await f.live()}catch(e){retries.push(e.message);return {retired,retries,errors:f.errors}}
      }
      try{await f.live();await f.write()}catch(e){return {retired,retries,error:e.message,errors:f.errors,preparations:f.preparations}}
      const retiredCorrect=mode==='delete'
       ? retired.status==='stale'&&retired.rows===1&&retired.dependent===1&&retired.storageUnavailable
       : retired.status==='closed'&&retired.rows===0&&retired.dependent===0
      return retiredCorrect&&retired.errors===1&&retired.handlers[0]===0&&retired.handlers[1]===1&&retired.mutations===0&&f.errors.length===1&&
       f.rows.utils.getState().status==='live'&&f.rows.has('live')&&
       f.messages.filter(m=>m.type==='Mutation').length===before+1 ? true : {retired,retries,errors:f.errors}
     },mode)
     if(outcome!==true)failures.push({mode,serverLedger,...outcome})
    } finally {await page.evaluate(()=>providerRecovery.close())}
   }
   return failures.length?failures:true
  }finally{await peer.close()}
 })
 await proof('real KitScope/provider reopens a scope purged by another document without reporting an error', async () => {
  const peer = await context.newPage()
  await ready(peer)
  try {
   for(const serverLedger of [true]) {
    const name='provider-initial-retired-'+crypto.randomUUID()
    await peer.evaluate(async name=>{
     const raw=await syncTest.indexedDbAdapter({name})
     const registry=syncTest.openedScopeRegistry({adapter:raw,deployment:'test'})
     try {await registry.activate('A');await registry.purgeOtherScopes({keep:'B'})}
     finally {registry.close();await raw.close()}
    },name)
    await page.evaluate(async options=>{globalThis.providerRecovery=await syncTest.registryRecoveryBrowser(options)},
     {name,serverLedger,initialRetired:'peer'})
    try {
     const result=await page.evaluate(async()=>{
      const f=providerRecovery
      try {
       await f.live();await f.write()
       return f.dependent.has('live')&&f.errors.length===0&&f.beforeActivation.length>0&&
        f.beforeActivation.every(frame=>frame.rows===0&&frame.dependent===0&&!frame.canDeliver)&&
        f.preparations.some(preparation=>preparation.scope==='A'&&preparation.confirmed) ? true :
        {dependent:f.dependent.toArray,rows:f.rows.toArray,state:f.rows.utils.getState(),errors:f.errors,preparations:f.preparations,beforeActivation:f.beforeActivation}
      }
      catch(e){return {error:e.message,errors:f.errors}}
     })
     if(result!==true)return {serverLedger,...result}
    }finally{await page.evaluate(()=>providerRecovery.close())}
   }
   return true
  }finally{await peer.close()}
 })
 await proof('two independent browser tabs reject old lifetime writes and snapshots before retirement notification', async () => {
  // Separate contexts do not share IndexedDB. Two tabs in the SAME browser context
  // are the real cross-tab storage boundary; they have independent JavaScript heaps.
  const peer = await context.newPage()
  await ready(peer)
  const name='epoch-tabs-'+crypto.randomUUID()
  try {
   await page.evaluate(async name => {
    const raw=await syncTest.indexedDbAdapter({name})
    const channel={publish(){},subscribe(){return()=>{}}}
    const registry=syncTest.openedScopeRegistry({adapter:raw,deployment:'test',channel})
    await registry.activate('A')
    const sent=[];let receive
    const client={onUpdate(ref,args,cb){receive=cb;queueMicrotask(()=>cb([{_id:'old'}]));const off=()=>{};return Object.assign(off,{unsubscribe:off,getCurrentValue:()=>[{_id:'old'}]})},async mutation(ref,args){sent.push(args);return null}}
    const kit=syncTest.createKit({client,adapter:registry.adapter,scope:'A',serverLedger:true})
    const rows=kit.collection({id:'rows',query:syncTest.makeFunctionReference('tabs:rows'),mutations:{write:{mutation:syncTest.makeFunctionReference('tabs:write')}}})
    await rows.preload();await rows.utils.awaitSync()
    globalThis.epochTabs={raw,registry,kit,rows,sent,receive}
   },name)
   await peer.evaluate(async name => {
    const raw=await syncTest.indexedDbAdapter({name})
    const registry=syncTest.openedScopeRegistry({adapter:raw,deployment:'test',channel:{publish(){},subscribe(){return()=>{}}}})
    await registry.purgeOtherScopes({keep:'B'});await registry.activate('A')
    await registry.adapter.write('A','fresh','NEW')
    registry.close();await raw.close()
   },name)
   return await page.evaluate(async()=>{
    const {raw,registry,kit,rows,sent,receive}=globalThis.epochTabs
    let rejected=false,snapshotRejected=false
    try{await rows.mutations.write({value:'late-old'})}catch{rejected=true}
    try{await registry.adapter.write('A','late','OLD')}catch{snapshotRejected=true}
    receive([{_id:'late-snapshot'}]);await new Promise(r=>setTimeout(r,20))
    const keys=(await raw.entries('A')).map(e=>e.key)
    const passed=rejected&&snapshotRejected&&sent.length===0&&rows.utils.getState().status==='closed'&&keys.join(',')==='fresh'&&await raw.read('A','fresh')==='NEW'
    await kit.close().catch(()=>{});registry.close();await raw.close();delete globalThis.epochTabs
    return passed
   })
  } finally {await peer.close()}
 })
 await proof('two browser tabs upgrade or delete storage and recover the same registry kit', async () => {
  const peer=await context.newPage();await ready(peer)
  try {
   // Each mode, ledger setting and repair style appears once (was the 8-cell product).
   for(const [mode,serverLedger,prepared] of [['upgrade',true,false],['delete',false,true]]) {
    const name='registry-recovery-'+crypto.randomUUID()
    await page.evaluate(async ({name,serverLedger,prepared})=>{
     const raw=await syncTest.indexedDbAdapter({name})
     const registry=syncTest.openedScopeRegistry({adapter:raw,deployment:'test'})
     await registry.activate('A')
     let calls=0,repair=false
     const client={onUpdate(_r,_a,yes){queueMicrotask(()=>yes([{_id:'live'}]));const stop=()=>{};return Object.assign(stop,{unsubscribe:stop,getCurrentValue:()=>[{_id:'live'}]})},async mutation(){calls++;return null}}
     const kit=syncTest.createKit({client,adapter:registry.adapter,scope:'A',serverLedger,
      beforeScope:prepared?async(scope,{confirmed})=>{if(repair){if(!confirmed)throw Error('unconfirmed repair');await registry.purgeOtherScopes({keep:scope});await registry.activate(scope)}}:undefined})
     const rows=kit.collection({id:'rows',query:syncTest.makeFunctionReference('recovery:rows'),mutations:{write:syncTest.makeFunctionReference('recovery:write')}})
     await rows.preload();await rows.utils.awaitSync()
     const dependent=syncTest.createLiveQueryCollection(q=>q.from({row:rows}));const subscription=dependent.subscribeChanges(()=>{});await dependent.preload()
     const old=raw.withScopeEpoch('A',await raw.scopeRegistry.epoch('A'))
     globalThis.registryRecovery={raw,registry,kit,rows,dependent,subscription,old,calls:()=>calls,repair:()=>{repair=true}}
    },{name,serverLedger,prepared})
    await peer.evaluate(async({name,mode})=>{
     const request=mode==='delete'?indexedDB.deleteDatabase(name):indexedDB.open(name,4)
     if(mode==='upgrade')request.onupgradeneeded=()=>request.result.createObjectStore('future')
     await new Promise((yes,no)=>{request.onsuccess=()=>{if(mode==='upgrade')request.result.close();yes()};request.onerror=()=>no(request.error)})
    },{name,mode})
    const result=await page.evaluate(async prepared=>{
     const {raw,registry,kit,rows,dependent,subscription,old,calls,repair}=globalThis.registryRecovery
     try {
      let failures=0
      for(let i=0;i<2;i++)try{await kit.setScope('A')}catch(e){if(e.name==='ScopeRetiredError')failures++}
      await rows.utils.retryPersistence().catch(()=>{})
      if(prepared){await kit.setScope(null);repair()}else await registry.activate('A')
      await kit.setScope('A');await rows.utils.awaitSync();await rows.mutations.write({})
      for(let i=0;i<100&&!dependent.has('live');i++)await new Promise(r=>setTimeout(r,5))
      let fenced=false;try{await old.write('A','late','OLD')}catch(e){fenced=e.name==='ScopeRetiredError'}
      return failures===2&&rows.utils.getState().status==='live'&&rows.toArray[0]?._id==='live'&&dependent.has('live')&&calls()===1&&fenced&&await raw.read('A','late')===undefined
     }finally{subscription.unsubscribe();await dependent.cleanup();await kit.close().catch(()=>{});registry.close();await raw.close();delete globalThis.registryRecovery}
    },prepared)
    if(!result)return {mode,serverLedger,prepared}
   }
   return true
  }finally{await peer.close()}
 })
 await proof('cleanup reports a superseded IndexedDB scope without deleting its newer data', async () => page.evaluate(async () => {
  const raw=await syncTest.indexedDbAdapter({name:'receipt-'+crypto.randomUUID()})
  await raw.scopeRegistry.register('prod','old');await raw.write('old','row','private')
  let armed=true
  const registry=syncTest.openedScopeRegistry({deployment:'prod',adapter:{...raw,scopeRegistry:{...raw.scopeRegistry,
   async transition(...args){if(armed){armed=false;await raw.scopeRegistry.transition('old','retire');await raw.scopeRegistry.transition('old','activate');await raw.write('old','row','newer')}return raw.scopeRegistry.transition(...args)}
  }}})
  try{
   const receipt=await registry.purgeOtherScopes({keep:'current'})
   return receipt.purged.length===0&&receipt.superseded.join(',')==='old'&&await raw.read('old','row')==='newer'
  }finally{registry.close();await raw.close()}
 }))
 await proof('query refusal clears only its source while another collection can write', async () => page.evaluate(async () => {
  const {createKit,indexedDbAdapter,makeFunctionReference}=syncTest
  const adapter=await indexedDbAdapter({name:crypto.randomUUID()})
  const watchers=new Map();let sent=0
  const client={
   onUpdate(ref,_args,yes,no){watchers.set(syncTest.getFunctionName(ref),{yes,no});queueMicrotask(()=>yes([{_id:'row',name:'saved'}]));return()=>{}},
   query:async()=>[{_id:'row',name:'saved'}],
   mutation:async()=>{sent++;return null},
  }
  const kit=createKit({adapter,client,scope:'refused-reader'})
  const broken=kit.collection({id:'broken',query:makeFunctionReference('refusal:broken')})
  const good=kit.collection({id:'good',query:makeFunctionReference('refusal:good'),mutations:{edit:makeFunctionReference('refusal:edit')}})
  await Promise.all([broken.preload(),good.preload()]);await Promise.all([broken.utils.awaitSync(),good.utils.awaitSync()])
  watchers.get('refusal:broken').no(new syncTest.KitError({code:'UnknownFailure'}))
  let rejection
  try{await good.mutations.edit({})}catch(error){rejection=String(error)}
  const ok=broken.toArray.length===0&&good.toArray.length===1&&!good.utils.getWriteState().held&&sent===1&&!rejection
  await kit.close();await adapter.close()
  return ok||{sent,rejection}
 }))
 await proof('cold and warm list/object/pages publish rows before final readiness', async () => page.evaluate(async () => {
  const {kitCollection,indexedDbAdapter,makeFunctionReference,createLiveQueryCollection}=syncTest
  for(const kind of ['list','object','pages']) for(const warm of [false,true]) {
   const store=await indexedDbAdapter({name:crypto.randomUUID()});let receive
   const result=kind==='object'?{_id:'row'}:kind==='pages'?{page:[{_id:'row'}],continueCursor:'',isDone:true}:[{_id:'row'}]
   const client={onUpdate(_r,_a,yes){receive=()=>yes(result);return()=>{}}}
   const options={id:'atomic',scope:'atomic',query:makeFunctionReference('atomic:'+kind),adapter:store,client}
   if(kind==='pages') options.pageSize=2
   if(warm){const seed=kitCollection(options);void seed.preload();receive();await seed.utils.awaitSync();await seed.utils.close()}
   const c=kitCollection(options),q=createLiveQueryCollection(q=>q.from({row:c})),frames=[]
   const record=(source,count)=>frames.push({source,count,status:c.utils.getState().status})
   const off=c.utils.subscribeState(()=>record('state',c.toArray.length))
   const rows=c.subscribeChanges(()=>record('rows',c.toArray.length))
   const live=q.subscribeChanges(()=>record('query',q.toArray.length))
   void q.preload();if(!warm)receive();await q.preload()
   const bad=frames.filter(f=>['historical','live'].includes(f.status)&&f.count!==1)
   off();rows.unsubscribe();live.unsubscribe();await q.cleanup();await c.utils.close();await store.close()
   if(bad.length) return {kind,warm,bad}
  }
  return true
 }))
 await proof('closed real SDK queries retain IndexedDB snapshots before and during close', async () => page.evaluate(async () => {
  const {kitCollection,indexedDbAdapter,makeFunctionReference,ConvexClient,ConvexReactClient}=syncTest
  class Socket {constructor(){queueMicrotask(()=>this.onopen?.())} send(){} close(){queueMicrotask(()=>this.onclose?.())}}
  for(const SDK of [ConvexClient,ConvexReactClient]) for(const mode of ['before-open','before-query','during-query']) {
   const store=await indexedDbAdapter({name:crypto.randomUUID()})
   const query=makeFunctionReference('review21:list')
   const seed=kitCollection({id:'rows',scope:'review21-close',query,adapter:store,client:{onUpdate(_r,_a,yes){queueMicrotask(()=>yes([{_id:'saved'}]));return()=>{}}}})
   await seed.preload();await seed.utils.awaitSync();await seed.utils.close()
   const sdk=new SDK('https://example.convex.cloud',{webSocketConstructor:Socket,logger:false})
   if(mode==='before-open') await sdk.close()
   // This closure-only peer never installs auth; scope is a saved-cache partition.
   const c=kitCollection({auth:false,id:'rows',scope:'review21-close',query,adapter:store,client:sdk})
   void c.preload()
   for(let i=0;i<100&&!c.has('saved');i++) await new Promise(r=>setTimeout(r,5))
   if(mode==='before-query') await sdk.close()
   const refresh=c.utils.refresh();void refresh.catch(()=>{})
   if(mode==='during-query') await sdk.close()
   const outcome=await Promise.race([refresh.then(()=>false,()=>true),new Promise(r=>setTimeout(()=>r(false),300))])
   if(!outcome||!c.has('saved')||c.utils.getState().status!=='stale') return {sdk:SDK.name,mode,outcome,saved:c.has('saved'),state:c.utils.getState(),entries:await store.entries('review21-close')}
   await c.utils.close();await sdk.close()
   if((await store.entries('review21-close')).length!==1) return false
   await store.close()
  }
  return true
 }))
 await proof('CDP offline vetoes a still-connected SDK state and reconnect resumes guarded delivery', async () => {
  await page.evaluate(async () => {
   globalThis.platformCalls=0
   const client={onUpdate(_r,_a,receive){queueMicrotask(()=>receive([{_id:'row'}]));return()=>{}},connectionState:()=>({isWebSocketConnected:true}),mutation:async()=>{platformCalls++;return null}}
   globalThis.platformCollection=syncTest.kitCollection({id:'platform',scope:'Alice-platform',client,query:syncTest.makeFunctionReference('x:list'),mutations:{write:syncTest.makeFunctionReference('x:write')}})
   await platformCollection.preload();await platformCollection.utils.awaitSync()
  })
  await context.setOffline(true)
  try {
   await page.waitForFunction(()=>platformCollection.utils.getState().status==='stale')
   const held=await page.evaluate(async()=>{
    globalThis.platformWrite=platformCollection.mutations.write({});void platformWrite.catch(()=>{})
    await platformCollection.utils.flushWrites()
    return !navigator.onLine&&!platformCollection.utils.getWriteState().online&&platformCalls===0
   })
   assert.equal(held,true)
  } finally { await context.setOffline(false) }
  return page.evaluate(async()=>{await platformWrite;await platformCollection.utils.flushWrites();const good=platformCalls===1&&platformCollection.utils.getWriteState().online;await platformCollection.utils.close();return good})
 })
 await proof('discard releases delivery while abandoned native promise remains unresolved',()=>page.evaluate(async()=>{
  const storage=await syncTest.indexedDbAdapter({name:'interrupt-native'});let release,calls=0
  const native=new Promise(yes=>{release=yes})
  const q=syncTest.deliveryQueue({storage,scope:'Alice',online:()=>true,execute:async()=>++calls===1?native:null,ledger:f=>f()})
  const definition={targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}}
  q.register('a',definition);await q.flush();void q.enqueue('a','x:run',{}).catch(()=>{})
  while(calls<1)await new Promise(r=>setTimeout(r,1))
  const saved=await storage.outbox('Alice',s=>s.entries[0]);await q.discardWrite(saved.id)
  await q.enqueue('a','x:run',{});await q.flush();await q.close()
  release(null);await storage.close();return calls===2
 }))
	await proof('phase27b-applied-owner-close ledger and fallback outcomes', () => multitabClosedAppliedChecks({ browser, ready, saveEvidence }))
	await proof('phase27b-lifecycle live issuer and departed document', () => multitabLifecycleChecks({ browser, ready, saveEvidence }))
	await proof('phase27b shared IndexedDB multitab write outcomes', () => multitabWriteChecks({ browser, ready, saveEvidence }))
	await proof('phase29 reconnect latency timeline', async () => {
		const observations = []
		// The former phase27 proof (14 writes, drop, both SDKs) is the 'drop' cell here; its
		// assertions moved below. 'no-cut' only re-proved what every other cell proves.
		for (const [sdk, scenario] of [
			['simple', { cut: true, label: 'drop' }],
			['react', { cut: true, label: 'drop' }],
			['react', { cut: 'recovery', label: 'recovery' }],
			['simple', { cut: true, cutAfter: 5, replayReplyDelay: 2500, label: 'late-plain-replay' }],
		]) {
				await ready(page)
				const result = await page.evaluate(options => syncTest.reconnectWriteBrowser(options), {
					// 12 paced writes outlast the drop, reconnect and late replay (all by write 6).
					sdk, ...scenario, accord: true, count: 12, name: 'latency-' + crypto.randomUUID(),
				})
				observations.push({ ...result, scenario: scenario.label })
			}
		saveEvidence('phase29-reconnect-latency', observations)
		for (const result of observations) {
			assert.equal(result.outcomes.length, 12)
			assert(result.outcomes.every(o => o.success && o.result === 'applied-' + o.index))
			assert.equal(result.ledger.length, 12)
			assert.equal(new Set(result.ledger.map(entry => entry.index)).size, 12)
			assert(result.ledger.every(entry => entry.applications === 1))
			assert(result.stored.every(entry => entry.success))
			assert.equal(result.stored.length, 6)
			if (result.scenario === 'late-plain-replay') {
				const sent = result.events.find(event => event.type === 'wire-send' && event.index === 6)
				const plain = result.outcomes.find(outcome => outcome.index === 5)
				const replay = result.events.filter(event => event.type === 'wire-send' && event.index === 5)
				assert.equal(replay.length, 2)
				assert.equal(new Set(replay.map(event => event.requestId)).size, 1)
				assert.equal(new Set(replay.map(event => event.connection)).size, 2)
				assert.equal(result.ledger.find(entry => entry.index === 5).receives, 2)
				assert(sent.at < plain.at, result.sdk + ' kit handoff must precede unrelated replay reply')
			}
			if (result.scenario === 'drop') {
				for (const phase of ['offline', 'confirming', 'live']) assert(result.issued.some(entry => entry.kind === 'kit' && entry.phase === phase), result.sdk + ' issuance in ' + phase)
				assert(result.events.some(event => event.type === 'drop-with-applied-write-outstanding'))
				assert(result.ledger.some(entry => entry.receives > 1), result.sdk + ' SDK retried an outstanding request')
			}
			assert.equal(result.connections, 2)
			assert.equal(result.final.pendingCount, 0)
			assert.equal(result.final.canDeliver, true)
		}
		return true
	})
	await proof(
		'phase26 native offline reload atomically publishes saved rows and queued predictions',
		async () => {
			const observations = []
			// One cell per result kind; SDKs alternate (both SDKs share the restore path).
			for (const [sdk, resultKind] of [['simple', 'array'], ['react', 'object'], ['simple', 'page']]) {
					const options = { name: 'atomic-restore-' + crypto.randomUUID(), sdk, resultKind }
					await ready(page)
					const seed = await page.evaluate(async (options) => {
						const fixture = await syncTest.atomicRestoreBrowser(options)
						try {
							return await fixture.seed()
						} finally {
							await fixture.close()
						}
					}, options)
					assert.equal(seed.rows[0], 'predicted')
					await ready(page)
					const restored = await page.evaluate(async (options) => {
						const fixture = await syncTest.atomicRestoreBrowser({ ...options, offline: true })
						try {
							return await fixture.restored()
						} finally {
							await fixture.close()
						}
					}, options)
					observations.push({ sdk, resultKind, seed, ...restored })
				}
			saveEvidence('phase26-atomic-restore', observations)
			for (const result of observations) {
				const label = result.sdk + '/' + result.resultKind
				assert.equal(result.pending, 1, 'restored durable write ' + label)
				for (const seam of ['source', 'dependent', 'rendered']) {
					const emitted = result.events.filter((event) => event[seam].length)
					assert(emitted.length > 0, 'no observations at ' + seam + ' ' + label)
					assert(
						emitted.every((event) => event[seam][0] === 'predicted'),
						'unpredicted saved row at ' + seam + ' ' + label + ' ' + JSON.stringify(emitted),
					)
				}
				assert.equal(result.dom, 'predicted', 'rendered restored row value ' + label)
				assert.equal(
					result.firstFormValue,
					'predicted',
					'form keeps its first restored value ' + label,
				)
			}
			return true
		},
	)
	await proof(
		'UNAUTHENTICATED refusal clears real IndexedDB and fences an offline reload',
		async () => {
			const cleared = await page.evaluate(async () => {
				const adapter = await syncTest.indexedDbAdapter({ name: 'unauthenticated-refusal' })
				let refuse
				const client = {
					onUpdate(_r, _a, receive, reject) {
						refuse = reject
						queueMicrotask(() => receive([{ _id: 'saved', name: 'private' }]))
						return () => {}
					},
				}
				const c = syncTest.kitCollection({
					id: 'private',
					query: syncTest.makeFunctionReference('private:list'),
					scope: 'Alice',
					adapter,
					client,
				})
				await c.preload()
				await c.utils.awaitSync()
				if ((await adapter.entries('Alice')).length !== 1)
					throw Error('fixture did not persist the private snapshot')
				refuse(new syncTest.ConvexError({ code: 'UNAUTHENTICATED' }))
				await c.utils.retryPersistence()
				const good =
					c.size === 0 &&
					c.utils.getState().status === 'error' &&
					(await adapter.entries('Alice')).length === 0
				await c.utils.close()
				await adapter.close()
				return good
			})
			assert.equal(cleared, true, 'refusal must remove rows and their durable snapshot')
			await ready(page)
			return page.evaluate(async () => {
				const adapter = await syncTest.indexedDbAdapter({ name: 'unauthenticated-refusal' })
				const client = {
					onUpdate() {
						return () => {}
					},
					connectionState: () => ({ isWebSocketConnected: false }),
				}
				const c = syncTest.kitCollection({
					id: 'private',
					query: syncTest.makeFunctionReference('private:list'),
					scope: 'Alice',
					adapter,
					client,
				})
				void c.preload().catch(() => {})
				await c.utils.retryPersistence()
				const good = c.size === 0 && (await adapter.entries('Alice')).length === 0
				await c.utils.close()
				await adapter.close()
				return good
			})
		},
	)
	await proof('real IndexedDB full conformance', () =>
		page.evaluate(async () => {
			const d = await syncTest.indexedDbAdapter({ name: 'conformance' })
			try {
				await syncTest.checkPersistence(d)
				return true
			} finally {
				await d.close()
			}
		}),
	)
	await proof('held transaction reaches deadline and the aborted marker cannot commit later', () =>
		page.evaluate(async () => {
			const name = 'held-transaction'
			const d = await syncTest.indexedDbAdapter({ name, operationTimeoutMs: 50 })
			const request = indexedDB.open(name)
			const other = await new Promise((resolve) => {
				request.onsuccess = () => resolve(request.result)
			})
			const blocker = other.transaction('scopes', 'readwrite')
			const finished = new Promise((resolve) => {
				blocker.oncomplete = resolve
			})
			let hold = true
			const keep = () => {
				const read = blocker.objectStore('scopes').get('viewer')
				read.onsuccess = () => {
					if (hold) keep()
				}
			}
			keep()
			const watchdog = setTimeout(() => {
				hold = false
			}, 500)
			let reason
			try {
				await d.mark('viewer', 'refused')
			} catch (error) {
				reason = error.reason
			}
			clearTimeout(watchdog)
			hold = false
			await finished
			try {
				return (
					reason === 'timeout' &&
					(await d.pending('viewer')).length === 0 &&
					(await d.entries('viewer')).length === 0
				)
			} finally {
				other.close()
				await d.close()
			}
		}),
	)

	const peer = await context.newPage()
	await ready(peer)
	await proof(
		'two tabs default channel clears mounted rows and durable refusal blocks restart',
		async () => {
			for (const tab of [page, peer]) {
				await tab.evaluate(async () => {
					globalThis.driver = await syncTest.indexedDbAdapter({ name: 'tabs' })
					globalThis.callbacks = []
					const client = {
						onUpdate(ref, args, success, error) {
							callbacks.push({ success, error })
							return () => {}
						},
					}
					globalThis.rows = syncTest.kitCollection({id:'tasks',query:syncTest.makeFunctionReference('tasks:list'),client,scope:'viewer',adapter:driver})
					void rows.preload().catch(() => {})
				})
				await tab.waitForFunction(() => callbacks.length > 0)
				await tab.evaluate(async () => {
					callbacks[0].success([{ _id: 'saved' }])
					await rows.utils.awaitSync()
				})
			}
			await page.evaluate(() =>
				callbacks[0].error(new syncTest.ConvexError({ code: 'DENIED', message: 'Access refused' })),
			)
			await peer.waitForFunction(
				() => rows.toArray.length === 0 && rows.utils.getState().status === 'error',
			)
			const fenced = await peer.evaluate(async () => {
				await rows.utils.close()
				const source = syncTest.kitCollection({
					id:'tasks', query:syncTest.makeFunctionReference('tasks:list'),
					client: {
						onUpdate() {
							return () => {}
						},
					},
					scope: 'viewer',
					adapter: driver,
				})
				void source.preload().catch(() => {})
				await new Promise((r) => setTimeout(r, 30))
				const safe = source.toArray.length === 0
				await source.utils.close()
				await driver.close()
				return safe
			})
			await page.evaluate(async () => {
				await rows.utils.close()
				await driver.close()
			})
			return fenced
		},
	)
	for (const [sdk, resultKind] of [['simple','array'],['react','page']])
			await proof(`phase24 two tabs ${sdk} ${resultKind} recovery requires own confirmed answer`, async () => {
				for (const tab of [page,peer])
					await tab.evaluate(async options => {globalThis.peerRecovery=await syncTest.peerRecoveryBrowser(options)}, {sdk,resultKind,name:`phase24-${sdk}-${resultKind}`})
				await page.evaluate(()=>peerRecovery.refuse())
				await peer.waitForFunction(()=>peerRecovery.state().status==='error')
				await page.evaluate(()=>peerRecovery.answer('first-recovered'))
				await peer.waitForFunction(()=>!peerRecovery.state().connected)
				assert.deepEqual(await peer.evaluate(()=>peerRecovery.state().rows),[])
				assert.equal(await peer.evaluate(()=>peerRecovery.state().status),'error')
				await peer.evaluate(()=>peerRecovery.reopen())
				assert.deepEqual(await peer.evaluate(()=>peerRecovery.state().rows),[])
				await peer.evaluate(()=>peerRecovery.answer('own-confirmed-answer'))
				await peer.waitForFunction(()=>peerRecovery.state().rows[0]==='own-confirmed-answer')
				for (const tab of [page,peer]) await tab.evaluate(()=>peerRecovery.close())
				return true
			})
	await peer.close()
	await proof('browser deletion recovers a live module kit without reload or unhandled rejection', () =>
        page.evaluate(async () => {
            const failures = []
            const failed = event => { failures.push(String(event.reason)); event.preventDefault() }
            addEventListener('unhandledrejection', failed)
            const d = await syncTest.indexedDbAdapter({name:'delete'})
            const query = syncTest.makeFunctionReference('delete:rows')
            const write = syncTest.makeFunctionReference('delete:write')
            const calls = []
            const client = {onUpdate(_ref,_args,receive){queueMicrotask(()=>receive([{_id:'row'}]));return()=>{}},mutation:async(_ref,args)=>{calls.push(args._sync);return null}}
            const kit = syncTest.createKit({client,adapter:d,scope:'A',serverLedger:true})
            const rows = kit.collection({id:'rows',query,mutations:{write}})
            const dependent=syncTest.createLiveQueryCollection(q=>q.from({row:rows}));const subscription=dependent.subscribeChanges(()=>{});await dependent.preload()
            try {
                await rows.preload(); await rows.mutations.write()
                await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase('delete');r.onsuccess=resolve;r.onerror=reject})
                await kit.setScope('A'); await rows.utils.awaitSync()
                await rows.mutations.write(); await rows.utils.retryPersistence()
                await new Promise(resolve=>setTimeout(resolve,0))
                return dependent.has('row') && calls.length===2 && calls[0].clientId!==calls[1].clientId && calls[1].seq===1 && rows.utils.getState().status==='live' && !rows.utils.getWriteState().storageUnavailable && !failures.length
            } finally {subscription.unsubscribe();await dependent.cleanup();await kit.close();await d.close();removeEventListener('unhandledrejection',failed)}
        }),
    )
	await proof('blocked upgrade rejects and late open does not leak a connection', () =>
		page.evaluate(async () => {
			const request = indexedDB.open('blocked', 1)
			const db = await new Promise((resolve) => {
				request.onsuccess = () => resolve(request.result)
			})
			const factory = {
				open(name) {
					return indexedDB.open(name, 2)
				},
			}
			let reason
			try {
				await syncTest.indexedDbAdapter({
					name: 'blocked',
					indexedDB: factory,
					openTimeoutMs: 100,
				})
				return false
			} catch (e) {
				reason = e.reason
			}
			db.close()
			await new Promise((r) => setTimeout(r, 20))
			return reason === 'blocked'
		}),
	)
	await page.route('https://quota.test/**', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
	)
	await page.goto('https://quota.test/')
	const cdp = await context.newCDPSession(page)
	await cdp.send('Storage.overrideQuotaForOrigin', {
		origin: 'https://quota.test',
		// Leave room for schema/protocol setup; the 16 MiB payload must still fail.
		quotaSize: 1024 * 1024,
	})
	await page.addScriptTag({ content: bundle.outputFiles[0].text })
	await proof('real quota failure aborts payload and metadata atomically', () =>
		page.evaluate(async () => {
			const d = await syncTest.indexedDbAdapter({ name: 'quota' })
			try {
				await d.write(
					'q',
					'big',
					Array.from({ length: 256 }, () =>
						Array.from(crypto.getRandomValues(new Uint8Array(65536)), (v) =>
							String.fromCharCode(32 + (v % 95)),
						).join(''),
					).join(''),
				)
				return false
			} catch (e) {
				return e.reason === 'quota' && (await d.entries('q')).length === 0
					? true
					: { reason: e.reason, name: e.name, cause: e.cause?.name, message: e.message }
			} finally {
				await d.close()
			}
		}),
	)
	await cdp.send('Storage.overrideQuotaForOrigin', { origin: 'https://quota.test' })
	await context.close()
	const stale = Object.keys(PROOF_SECONDS).filter(name => !seen.has(name))
	assert.deepEqual(stale, [], 'PROOF_SECONDS lists proofs that no longer exist')
	if (!shard && !process.env.SYNC_BROWSER_FILTER) assert.equal(results.length, seen.size, 'every proof ran')
	console.log(JSON.stringify({ engine: 'Chromium ' + browser.version(), shard: process.env.SYNC_BROWSER_SHARD ?? null, passed: results }, null, 2))
} finally {
	await browser.close()
}
