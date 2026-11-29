import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import * as api from '../dist/sync.mjs'
import { createNodeSQLitePersistence } from '../dist/sync/node.mjs'
import { createExpoSQLitePersistence } from '../dist/sync/expo.mjs'
import { sqliteShim } from '../test/fixture-sync/sqlite-shim.ts'
import { driverWorkload } from './bench-sync-driver-workload.mjs'
const output = resolve(process.argv[2] ?? '/tmp/sync/phase5-driver-timings.json')
const directory = mkdtempSync('/tmp/sync-driver-bench-')
const { build } = createRequire(import.meta.url)('esbuild')
const bundle = await build({
	stdin: {
		contents:
			"import * as sync from './dist/sync.mjs'; import {createBrowserPersistence} from './dist/sync/browser.mjs';import {driverWorkload} from './scripts/bench-sync-driver-workload.mjs';globalThis.bench={sync,createBrowserPersistence,driverWorkload}",
		resolveDir: process.cwd(),
	},
	bundle: true,
	write: false,
	format: 'iife',
	platform: 'browser',
	logLevel: 'error',
})
const browser = await chromium.launch({ headless: true })
const opened = []
const results = []
try {
	const context = await browser.newContext()
	await context.route('https://bench.test/**', (r) =>
		r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
	)
	const page = await context.newPage()
	await page.goto('https://bench.test/')
	await page.addScriptTag({ content: bundle.outputFiles[0].text })
	const factories = {
		node: async () => createNodeSQLitePersistence(join(directory, 'node.sqlite')),
		'expo-shim': async () => {
			const db = sqliteShim(join(directory, 'expo.sqlite'))
			return { ...(await createExpoSQLitePersistence(db)), close: () => db.closeAsync() }
		},
	}
	const drivers = {}
	for (const [name, open] of Object.entries(factories)) {
		drivers[name] = await open()
		opened.push(drivers[name])
	}
	await page.evaluate(async () => {
		globalThis.driver = await bench.createBrowserPersistence({ name: 'driver-bench' })
	})
	const percentile = (samples, p) =>
		[...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]
	for (const count of [25, 250, 2500]) {
		const workloads = Object.fromEntries(
			Object.keys(drivers).map((name) => [
				name,
				driverWorkload(api, drivers[name], count, factories[name]),
			]),
		)
		await page.evaluate((count) => {
			globalThis.workload = bench.driverWorkload(bench.sync, driver, count, () =>
				bench.createBrowserPersistence({ name: 'driver-bench' }),
			)
		}, count)
		for (const operation of ['open', 'read', 'write', 'remove', 'purge', 'warmStart']) {
			const state = {
				uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
				power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], {
					encoding: 'utf8',
				}).trim(),
			}
			console.log('START', count, operation, JSON.stringify(state))
			const subjects = ['node', 'expo-shim', 'browser-chromium']
			for (const w of Object.values(workloads)) await w.prepare()
			await page.evaluate(() => workload.prepare())
			const sample = (name) =>
				name === 'browser-chromium'
					? page.evaluate((operation) => workload.sample(operation), operation)
					: workloads[name].sample(operation)
			for (let round = 0; round < 10; round++) for (const name of subjects) await sample(name)
			const samples = Object.fromEntries(subjects.map((name) => [name, []]))
			for (let round = 0; round < 1000; round++)
				for (let offset = 0; offset < 3; offset++) {
					const name = subjects[(round + offset) % 3]
					samples[name].push(await sample(name))
				}
			const summary = Object.fromEntries(
				subjects.map((name) => [
					name,
					{
						n: samples[name].length,
						p50: percentile(samples[name], 0.5),
						p99: percentile(samples[name], 0.99),
					},
				]),
			)
			const comparisons = Object.fromEntries(
				subjects.slice(1).map((name) => [
					name,
					{
						p50Ratio: summary[name].p50 / summary.node.p50,
						p50Difference: summary[name].p50 - summary.node.p50,
						p99Ratio: summary[name].p99 / summary.node.p99,
						p99Difference: summary[name].p99 - summary.node.p99,
					},
				]),
			)
			results.push({ rows: count, operation, state, summary, comparisons, samples })
			writeFileSync(
				output,
				JSON.stringify(
					{
						method:
							'1000 measured samples/cell; 10 warm-ups; rotating subjects in the same run; duration inside each runtime; connection open on seeded resident store; policy reads touch TTL/LRU; warm start measures createSync to saved rows in the observed collection; nearest rank milliseconds',
						engine: browser.version(),
						results,
					},
					null,
					2,
				),
			)
			console.log(JSON.stringify({ rows: count, operation, summary, comparisons }))
		}
	}
	await page.evaluate(() => driver.close())
	await context.close()
	console.log('Evidence:', output)
} finally {
	for (const d of opened) await d.close()
	await browser.close()
}
