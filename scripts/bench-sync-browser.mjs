// --prediction measures insert-to-mounted-useLiveQuery; --registry and --server-ledger select its four cells.
// Controlled browser/SDK benchmark. No backend or credentials required.
// node scripts/bench-sync-browser.mjs --out /tmp/sync/phase11-after.json
// Optional: --source /tmp/sync/phase11-baseline-src --samples 30 --rtt 80
// Compare --paginated vs array (default), --fresh vs saved (default),
// and --initial-scope vs pending-to-open (default). --prepare adds an async beforeScope callback.
// Scope timings include the committed empty frame and distinct B rows via a viewer query argument.
// --creation-delay 150 --initial-scope starts the SDK before kit creation.
// --auth-before-kit pending|applied|none separates preview eligibility cells.
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync , mkdtempSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { chromium } from '@playwright/test'
const { build } = createRequire(import.meta.url)('esbuild')
const option = (name, fallback) =>
	process.argv[process.argv.indexOf(name) + 1] && process.argv.includes(name)
		? process.argv[process.argv.indexOf(name) + 1]
		: fallback
const source = resolve(option('--source', 'src'))
const samples = Number(option('--samples', '30'))
const rtt = Number(option('--rtt', '80'))
const creationDelay = Number(option('--creation-delay', '0'))
const authBeforeKit = option('--auth-before-kit', 'pending')
if (!['pending', 'applied', 'none'].includes(authBeforeKit))
	throw Error('Invalid --auth-before-kit')
const prediction = process.argv.includes('--prediction')
const registry = process.argv.includes('--registry')
const serverLedger = process.argv.includes('--server-ledger')
const initialScope = process.argv.includes('--initial-scope')
const paginated = process.argv.includes('--paginated')
const prepare = process.argv.includes('--prepare')
const fresh = process.argv.includes('--fresh')
const queryDelay = Number(option('--query-delay', '0'))
if (
	!Number.isInteger(samples) ||
	samples < 30 ||
	!Number.isFinite(creationDelay) ||
	creationDelay < 0 ||
	!Number.isFinite(rtt) ||
	rtt < 0 ||
	!Number.isFinite(queryDelay) ||
	queryDelay < 0
)
	throw new Error('Require >=30 samples and nonnegative RTT/query delay')
const output = resolve(option('--out', join(mkdtempSync(join(tmpdir(), 'sync-browser-results-')), 'benchmark.json')))
const bundle = await build({
	plugins: [
		{
			name: 'fixture-source',
			setup(b) {
				b.onResolve({ filter: /^(?:\.\.?\/)+src\// }, (args) => ({
					path: resolve(
						source,
						args.path
							.split('src/')
							.at(-1)
							.replace(/(?<!\.ts)$/, '.ts'),
					),
				}))
			},
		},
	],
	stdin: {
		resolveDir: process.cwd(),
		contents: `
import {deliveryPredictionBrowser} from './test/fixture-sync/delivery-prediction-browser.mjs';
globalThis.deliveryPredictionBrowser=deliveryPredictionBrowser;
import React,{useLayoutEffect,useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,usePaginatedQuery} from 'convex/react';
import {makeFunctionReference} from 'convex/server';
import {useLiveQuery} from '@tanstack/react-db';
import {createKit,kitCollection} from ${JSON.stringify(source + '/sync.ts')};
import {indexedDbAdapter} from ${JSON.stringify(source + '/sync/browser.ts')};
import {KitScope} from ${JSON.stringify(source + '/react/kit-scope.ts')};
globalThis.bench={React,useLayoutEffect,useSyncExternalStore,createRoot,ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,usePaginatedQuery,makeFunctionReference,useLiveQuery,createKit,kitCollection,indexedDbAdapter,KitScope};
`,
	},
	nodePaths: [resolve('node_modules')],
	bundle: true,
	write: false,
	platform: 'browser',
	format: 'iife',
	define: { 'process.env.NODE_ENV': '"production"' },
})
const sourceHashes = Object.fromEntries(
	[
		'sync.ts',
		'sync/client.ts',
		'sync/collection.ts',
		'sync/delivery.ts',
		'sync/browser.ts',
		'sync/outbox-state.ts',
	].map((file) => [
		file,
		createHash('sha256')
			.update(readFileSync(resolve(source, file)))
			.digest('hex'),
	]),
)
const browser = await chromium.launch({ headless: true })
try {
	const context = await browser.newContext()
	await context.route('https://sync.test/**', (route) =>
		route.fulfill({
			contentType: 'text/html',
			body: '<!doctype html><title>Controlled sync benchmark</title><div id="root"></div>',
		}),
	)
	const page = await context.newPage()
	page.on('pageerror', (error) => console.error('BROWSER', error.message))
	await page.goto('https://sync.test/')
	await page.addScriptTag({ content: bundle.outputFiles[0].text })
	const result = prediction
		? await page.evaluate(
				async ({ samples, registry, serverLedger }) => {
					const fixture = await deliveryPredictionBrowser({
						name: 'prediction-' + crypto.randomUUID(),
						registry,
						serverLedger,
					})
					const observations = []
					try {
						// A separate gated sample proves prediction cannot wait for an outbox write.
						const gated = await fixture.sample('gate', true)
						if (!gated.microtask)
							throw Error('Prediction missed next-microtask visibility before persistence')
						await fixture.settle()
						for (let i = 0; i < samples; i++) {
							observations.push(await fixture.sample(i))
							await fixture.settle()
						}
						const values = observations.map((x) => x.milliseconds).sort((a, b) => a - b)
						return {
							samples,
							registry,
							serverLedger,
							gated,
							observations,
							summary: {
								mutationToMountedLiveQuery: {
									n: samples,
									p50: values[Math.ceil(samples * 0.5) - 1],
									p99: values[Math.ceil(samples * 0.99) - 1],
								},
								synchronous: observations.filter((x) => x.synchronous).length,
								nextMicrotask: observations.filter((x) => x.microtask).length,
							},
						}
					} finally {
						await fixture.close()
					}
				},
				{ samples, registry, serverLedger },
			)
		: await page.evaluate(
				async ({
					samples,
					rtt,
					queryDelay,
					initialScope,
					paginated,
					fresh,
					prepare,
					creationDelay,
					authBeforeKit,
				}) => {
					const {
						React,
						useLayoutEffect,
						useSyncExternalStore,
						createRoot,
						ConvexReactClient,
						ConvexProviderWithAuth,
						useConvexAuth,
						useQuery,
						usePaginatedQuery,
						makeFunctionReference,
						useLiveQuery,
						createKit,
						kitCollection,
						indexedDbAdapter,
						KitScope,
					} = bench
					const h = React.createElement,
						sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
					const rowsFor = (viewer) =>
						Array.from({ length: 190 }, (_, i) => ({
							_id: viewer + '-row-' + i,
							name: 'Row ' + i,
							viewer,
						}))
					const rows = rowsFor('A')
					const kitRef = makeFunctionReference('bench:kit'),
						hookRef = makeFunctionReference('bench:hook')
					// A deterministic protocol peer: native SDK serialization, subscriptions and auth
					// remain real. The peer does not validate JWTs or execute backend functions.
					function socketClass(trace) {
						return class Socket {
							version = { querySet: 0, identity: 0, ts: 'AAAAAAAAAAA=' }
							readyState = 0
							closed = false
							constructor() {
								setTimeout(() => {
									if (!this.closed) {
										this.readyState = 1
										trace.push({ at: performance.now(), type: 'SocketOpen' })
										this.onopen?.()
									}
								}, rtt / 2)
							}
							send(raw) {
								const message = JSON.parse(raw)
								trace.push({
									at: performance.now(),
									type: message.type,
									mods: message.modifications?.map((m) => ({
										type: m.type,
										queryId: m.queryId,
										path: m.udfPath,
										args: m.args,
									})),
								})
								setTimeout(
									() => {
										if (this.closed) return
										const previous = { ...this.version },
											modifications = []
										if (message.type === 'Authenticate')
											this.version.identity = message.baseVersion + 1
										else if (message.type === 'ModifyQuerySet') {
											this.version.querySet = message.newVersion
											for (const m of message.modifications)
												modifications.push(
													m.type === 'Add'
														? {
																type: 'QueryUpdated',
																queryId: m.queryId,
																value: paginated
																	? {
																			page: rowsFor(m.args[0]?.viewer ?? 'A'),
																			continueCursor: 'done',
																			isDone: true,
																		}
																	: rowsFor(m.args[0]?.viewer ?? 'A'),
																logLines: [],
																journal: null,
															}
														: { type: 'QueryRemoved', queryId: m.queryId },
												)
										} else return
										const response = {
											type: 'Transition',
											startVersion: previous,
											endVersion: { ...this.version },
											modifications,
										}
										this.onmessage?.({ data: JSON.stringify(response) })
									},
									rtt + (message.type === 'ModifyQuerySet' ? queryDelay : 0),
								)
							}
							close() {
								this.closed = true
								this.readyState = 3
								queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
							}
						}
					}
					async function until(test, label, diagnostics) {
						const start = performance.now()
						while (!test()) {
							if (performance.now() - start > 5000)
								throw new Error('Timeout ' + label + ' ' + JSON.stringify(diagnostics?.()))
							await sleep(1)
						}
					}
					const store = await indexedDbAdapter({ name: 'benchmark-' + crypto.randomUUID() })
					const seed = kitCollection({
						pageSize: paginated ? rows.length : undefined,
						id: 'rows',
						scope: 'A',
						args: { viewer: 'A' },
						adapter: store,
						query: kitRef,
						client: {
							onUpdate(_r, _a, yes) {
								queueMicrotask(() =>
									yes(paginated ? { page: rows, continueCursor: 'done', isDone: true } : rows),
								)
								return () => {}
							},
						},
					})
					if (!fresh) await seed.preload()
					if (!fresh) await seed.utils.awaitSync()
					await seed.utils.close()
					const observations = []
					for (let i = 0; i < samples; i++) {
						let lastFrame,
							viewer = 'A'
						const start = performance.now()
						const marks = {},
							trace = [],
							client = new ConvexReactClient('https://benchmark.convex.cloud', {
								webSocketConstructor: socketClass(trace),
								logger: false,
								unsavedChangesWarning: false,
							})
						const token =
							'e30.' +
							btoa(
								JSON.stringify({
									iat: Math.floor(Date.now() / 1000),
									exp: Math.floor(Date.now() / 1000) + 3600,
								}),
							) +
							'.sig'
						// Start the native socket before render-time kit creation, as in Accord.
						let releaseInitialToken
						if (creationDelay) {
							client.connectionState()
							if (authBeforeKit === 'pending') {
								const gate = new Promise((resolve) => {
									releaseInitialToken = resolve
								})
								client.setAuth(async () => {
									await gate
									return token
								})
							} else if (authBeforeKit === 'applied') client.setAuth(async () => token)
							await sleep(creationDelay)
						}
						marks.kitCreated = performance.now() - start
						const kit = createKit({
								scope: initialScope ? 'A' : null,
								adapter: store,
								client,
								beforeScope: prepare ? async () => {} : undefined,
							}),
							collection = kit.collection({
								id: fresh ? 'fresh-' + i : 'rows',
								args: () => ({ viewer }),
								query: kitRef,
								pageSize: paginated ? rows.length : undefined,
							})
						releaseInitialToken?.()
						const fetchAccessToken = async () => token
						function useAuth() {
							return { isLoading: false, isAuthenticated: true, fetchAccessToken }
						}
						const stamp = (name) => {
							marks[name] ??= performance.now() - start
						}
						// Both consumers mount in the same provider render. Different function names
						// prevent SDK deduplication from giving the kit the hook's cached answer.
						function Screen() {
							useSyncExternalStore(collection.utils.subscribeState, collection.utils.getState)
							const auth = useConvexAuth(),
								plain = paginated
									? usePaginatedQuery(hookRef, {}, { initialNumItems: rows.length }).results
									: useQuery(hookRef, {}),
								local = useLiveQuery((q) => q.from({ row: collection }))
							useLayoutEffect(() => {
								lastFrame = {
									count: local.data?.length ?? 0,
									status: collection.utils.getState().status,
									viewers: [...new Set((local.data ?? []).map((row) => row.viewer))],
									firstId: local.data?.[0]?._id,
								}
								if (auth.isAuthenticated) stamp('authConfirmed')
								if (plain?.length) stamp('hookFirstRows')
								if (local.data?.length) {
									stamp('kitFirstRows')
									if (collection.utils.getState().status === 'historical') stamp('kitSavedRows')
									if (collection.utils.getState().status === 'live') stamp('kitLiveRows')
								}
							})
							return h(
								'main',
								null,
								h('span', null, plain?.length ?? 0),
								h('span', null, local.data?.length ?? 0),
							)
						}
						const off = collection.utils.subscribeState(() => {
							if (collection.toArray.length) {
								const status = collection.utils.getState().status
								if (status === 'live') stamp('kitLiveCollection')
								if (status === 'historical') stamp('kitSavedCollection')
							}
						})
						const root = createRoot(document.getElementById('root'))
						root.render(
							h(
								ConvexProviderWithAuth,
								{ client, useAuth },
								h(KitScope, {
									kit: {
										initialScope: kit.initialScope,
										async setScope(scope) {
											await kit.setScope(scope)
											if (scope === 'A') {
												stamp('scopeOpened')
												await collection.utils.awaitSync()
												stamp('kitOpenedLive')
											}
										},
									},
									scope: 'A',
								}),
								h(Screen),
							),
						)
						await until(
							() =>
								marks.hookFirstRows !== undefined &&
								marks.kitFirstRows !== undefined &&
								marks.kitLiveCollection !== undefined &&
								marks.kitOpenedLive !== undefined,
							'rows',
							() => ({ marks, trace }),
						)
						const scope = {},
							switchingAt = performance.now()
						for (const [name, value] of [
							['toNull', null],
							['toB', 'B'],
							['backToA', 'A'],
						]) {
							const begin = performance.now()
							if (value !== null) viewer = value
							await kit.setScope(value)
							scope[name] = performance.now() - begin
							if (value === null) {
								await until(
									() => lastFrame?.count === 0,
									'committed empty frame',
									() => ({ lastFrame, scope }),
								)
								scope.toNullEmptyRows = performance.now() - begin
							} else {
								await collection.utils.awaitSync()
								await until(
									() =>
										lastFrame?.count === rows.length &&
										lastFrame.viewers.join(',') === value &&
										collection.utils.getState().status === 'live',
									'committed live scope rows',
									() => ({ lastFrame, scope }),
								)
								scope[name + 'LiveRows'] = performance.now() - begin
								if (value === 'B') {
									scope.aNullBLiveRows = performance.now() - switchingAt
									scope.bCommittedFrame = { ...lastFrame }
								}
							}
						}
						observations.push({
							marks,
							scope,
							trace: trace.map((item) => ({ ...item, at: item.at - start })),
						})
						off()
						root.unmount()
						await kit.close()
						await client.close()
					}
					await store.close()
					const percentile = (values, p) =>
						[...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]
					const stats = (values) => ({
						n: values.length,
						p50: percentile(values, 0.5),
						p99: percentile(values, 0.99),
					})
					return {
						samples,
						rtt,
						queryDelay,
						creationDelay,
						authBeforeKit,
						initialScope,
						paginated,
						fresh,
						prepare,
						rows: rows.length,
						scopeRows:
							'Distinct viewer-prefixed IDs from args() viewer; B frame must contain B only',
						summary: {
							savedFirst: {
								count: observations.filter(
									(o) =>
										o.marks.kitSavedRows !== undefined &&
										o.marks.kitSavedRows < o.marks.kitLiveRows,
								).length,
								total: samples,
								fraction:
									observations.filter(
										(o) =>
											o.marks.kitSavedRows !== undefined &&
											o.marks.kitSavedRows < o.marks.kitLiveRows,
									).length / samples,
							},
							kitFirstRowsMinusHook: stats(
								observations.map((o) => o.marks.kitFirstRows - o.marks.hookFirstRows),
							),
							kitOpenedLiveMinusHook: stats(
								observations.map((o) => o.marks.kitOpenedLive - o.marks.hookFirstRows),
							),
							...Object.fromEntries(
								[
									'authConfirmed',
									'scopeOpened',
									'kitOpenedLive',
									'hookFirstRows',
									'kitFirstRows',
									'kitLiveCollection',
									'kitSavedCollection',
									'kitSavedRows',
									'kitCreated',
								].map((key) => {
									const values = observations
										.map((o) => o.marks[key])
										.filter((v) => v !== undefined)
									return [key, values.length ? stats(values) : { n: 0, p50: null, p99: null }]
								}),
							),
							...Object.fromEntries(
								[
									'toNull',
									'toB',
									'backToA',
									'toNullEmptyRows',
									'toBLiveRows',
									'backToALiveRows',
									'aNullBLiveRows',
								].map((key) => ['setScope.' + key, stats(observations.map((o) => o.scope[key]))]),
							),
						},
						observations,
					}
				},
				{
					samples,
					rtt,
					queryDelay,
					initialScope,
					paginated,
					fresh,
					prepare,
					creationDelay,
					authBeforeKit,
				},
			)
	const document = {
		capturedAt: new Date().toISOString(),
		sourceHashes,
		head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
		source,
		browser: browser.version(),
		sourceBundleSha256: createHash('sha256').update(bundle.outputFiles[0].text).digest('hex'),
		...result,
		limitations: prediction
			? [
					'Controlled client boundary, real IndexedDB/registry/TanStack/React. No backend or native SDK mutation timing.',
					'Mutation call to layout-effect visibility; p99 at n=30 is maximum. Separate storage-gated probe excluded from timing samples.',
				]
			: [
					'Synthetic protocol peer, no backend/JWT validation or WorkOS.',
					'RTT uses browser timers plus half-RTT initial socket open; no real network.',
					'190 rows, one collection; --fresh uses a unique empty cache key per sample, otherwise warmed IndexedDB. --paginated uses one terminal page. Separate hook/kit query paths prevent SDK deduplication.',
					'Layout-effect timestamps measure committed rows, not physical paint. kitOpenedLive awaits the A scope-open promise and current collection awaitSync; first-row marks may precede scope opening. setScope promise marks are separate from committed empty/live rows; aNullBLiveRows covers A to null to B. Scope changes evaluate a viewer query argument and require distinct B row IDs and only B rows in the committed frame; token identity is unchanged, so this does not measure a fresh auth confirmation.',
					'Each sample has a fresh client/provider but shares the warmed adapter and browser process. p99 at n=30 is maximum.',
				],
	}
	mkdirSync(dirname(output), { recursive: true })
	writeFileSync(output, JSON.stringify(document, null, 2) + '\n')
	console.log(JSON.stringify({ output, summary: result.summary }, null, 2))
} finally {
	await browser.close()
}
