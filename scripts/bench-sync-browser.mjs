// Controlled browser/SDK benchmark. No backend or credentials required.
// node scripts/bench-sync-browser.mjs --out /tmp/sync/phase11-after.json
// Optional: --source /tmp/sync/phase11-baseline-src --samples 30 --rtt 80
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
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
const initialScope = process.argv.includes('--initial-scope')
const queryDelay = Number(option('--query-delay', '0'))
if (!Number.isInteger(samples) || samples < 30 || !Number.isFinite(rtt) || rtt < 0)
	throw new Error('Require >=30 samples and nonnegative RTT')
const output = resolve(option('--out', '/tmp/sync/phase11-benchmark.json'))
const bundle = await build({
	stdin: {
		resolveDir: process.cwd(),
		contents: `
import React,{useLayoutEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery} from 'convex/react';
import {makeFunctionReference} from 'convex/server';
import {useLiveQuery} from '@tanstack/react-db';
import {createKit,kitCollection} from ${JSON.stringify(source + '/sync.ts')};
import {indexedDbAdapter} from ${JSON.stringify(source + '/sync/browser.ts')};
import {KitScope} from ${JSON.stringify(source + '/react/kit-scope.ts')};
globalThis.bench={React,useLayoutEffect,createRoot,ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,makeFunctionReference,useLiveQuery,createKit,kitCollection,indexedDbAdapter,KitScope};
`,
	},
	nodePaths: [resolve('node_modules')],
	bundle: true,
	write: false,
	platform: 'browser',
	format: 'iife',
	define: { 'process.env.NODE_ENV': '"production"' },
})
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
	const result = await page.evaluate(
		async ({ samples, rtt, queryDelay, initialScope }) => {
			const {
				React,
				useLayoutEffect,
				createRoot,
				ConvexReactClient,
				ConvexProviderWithAuth,
				useConvexAuth,
				useQuery,
				makeFunctionReference,
				useLiveQuery,
				createKit,
				kitCollection,
				indexedDbAdapter,
				KitScope,
			} = bench
			const h = React.createElement,
				sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
			const rows = Array.from({ length: 190 }, (_, i) => ({ _id: 'row-' + i, name: 'Row ' + i }))
			const kitRef = makeFunctionReference('bench:kit'),
				hookRef = makeFunctionReference('bench:hook')
			// A deterministic protocol peer: native SDK serialization, subscriptions and auth
			// remain real. No JWT validation, server execution, or network is simulated.
			function socketClass(trace) {
				return class Socket {
					version = { querySet: 0, identity: 0, ts: 'AAAAAAAAAAA=' }
					readyState = 0
					closed = false
					constructor() {
						setTimeout(() => {
							if (!this.closed) {
								this.readyState = 1
								this.onopen?.()
							}
						}, rtt / 2)
					}
					send(raw) {
						const message = JSON.parse(raw)
						trace.push({
							at: performance.now(),
							type: message.type,
							mods: message.modifications?.map((m) => m.type),
						})
						setTimeout(() => {
							if (this.closed) return
							const previous = { ...this.version },
								modifications = []
							if (message.type === 'Authenticate') this.version.identity = message.baseVersion + 1
							else if (message.type === 'ModifyQuerySet') {
								this.version.querySet = message.newVersion
								for (const m of message.modifications)
									modifications.push(
										m.type === 'Add'
											? {
													type: 'QueryUpdated',
													queryId: m.queryId,
													value: rows,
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
							setTimeout(
								() => {
									if (!this.closed) this.onmessage?.({ data: JSON.stringify(response) })
								},
								rtt / 2 + (message.type === 'ModifyQuerySet' ? queryDelay : 0),
							)
						}, rtt / 2)
					}
					close() {
						this.closed = true
						this.readyState = 3
						queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
					}
				}
			}
			async function until(test, label) {
				const start = performance.now()
				while (!test()) {
					if (performance.now() - start > 5000) throw new Error('Timeout ' + label)
					await sleep(1)
				}
			}
			const store = await indexedDbAdapter({ name: 'benchmark-' + crypto.randomUUID() })
			const seed = kitCollection({
				id: 'rows',
				scope: 'A',
				adapter: store,
				query: kitRef,
				client: {
					onUpdate(_r, _a, yes) {
						queueMicrotask(() => yes(rows))
						return () => {}
					},
				},
			})
			await seed.preload()
			await seed.utils.awaitSync()
			await seed.utils.close()
			const observations = []
			for (let i = 0; i < samples; i++) {
				const marks = {},
					trace = [],
					client = new ConvexReactClient('https://benchmark.convex.cloud', {
						webSocketConstructor: socketClass(trace),
						logger: false,
						unsavedChangesWarning: false,
					})
				const kit = createKit({ scope: initialScope ? 'A' : null, adapter: store, client }),
					collection = kit.collection({ id: 'rows', query: kitRef })
				const token =
					'e30.' +
					btoa(
						JSON.stringify({
							iat: Math.floor(Date.now() / 1000),
							exp: Math.floor(Date.now() / 1000) + 3600,
						}),
					) +
					'.sig'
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
					const auth = useConvexAuth(),
						plain = useQuery(hookRef, {}),
						local = useLiveQuery((q) => q.from({ row: collection }))
					useLayoutEffect(() => {
						if (auth.isAuthenticated) stamp('authConfirmed')
						if (plain?.length) stamp('hookFirstRows')
						if (local.data?.length) {
							stamp('kitFirstRows')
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
				const root = createRoot(document.getElementById('root')),
					start = performance.now()
				root.render(
					h(
						ConvexProviderWithAuth,
						{ client, useAuth },
						h(KitScope, { kit, scope: 'A' }),
						h(Screen),
					),
				)
				await until(
					() =>
						marks.hookFirstRows !== undefined &&
						marks.kitFirstRows !== undefined &&
						marks.kitLiveCollection !== undefined,
					'rows',
				)
				const scope = {}
				for (const [name, value] of [
					['toNull', null],
					['toB', 'B'],
					['backToA', 'A'],
				]) {
					const begin = performance.now()
					await kit.setScope(value)
					scope[name] = performance.now() - begin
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
				initialScope,
				rows: rows.length,
				summary: {
					...Object.fromEntries(
						[
							'authConfirmed',
							'hookFirstRows',
							'kitFirstRows',
							'kitLiveCollection',
							'kitSavedCollection',
						].map((key) => {
							const values = observations.map((o) => o.marks[key]).filter((v) => v !== undefined)
							return [key, values.length ? stats(values) : { n: 0, p50: null, p99: null }]
						}),
					),
					...Object.fromEntries(
						['toNull', 'toB', 'backToA'].map((key) => [
							'setScope.' + key,
							stats(observations.map((o) => o.scope[key])),
						]),
					),
				},
				observations,
			}
		},
		{ samples, rtt, queryDelay, initialScope },
	)
	const document = {
		capturedAt: new Date().toISOString(),
		head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
		source,
		browser: browser.version(),
		...result,
		limitations: [
			'Synthetic protocol peer, no backend/JWT validation or WorkOS.',
			'RTT uses browser timers plus half-RTT initial socket open; no real network.',
			'190 list rows, one collection, warmed IndexedDB. Separate hook/kit query paths prevent SDK deduplication.',
			'Layout-effect timestamps measure committed rows, not physical paint. setScope measures promise completion, not new-auth live rows.',
			'Each sample has a fresh client/provider but shares the warmed adapter and browser process. p99 at n=30 is maximum.',
		],
	}
	mkdirSync(dirname(output), { recursive: true })
	writeFileSync(output, JSON.stringify(document, null, 2) + '\n')
	console.log(JSON.stringify({ output, summary: result.summary }, null, 2))
} finally {
	await browser.close()
}
