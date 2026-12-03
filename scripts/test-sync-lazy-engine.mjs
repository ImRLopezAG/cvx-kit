// node scripts/test-sync-lazy-engine.mjs [--source /tmp/sync/phase18-before/src]
// Dedicated correctness proof; never a comparative startup timing workload.
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'
const { build } = createRequire(import.meta.url)('esbuild')
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback
const source = resolve(arg('--source', 'src'))
const output = resolve(arg('--out', join(mkdtempSync(join(tmpdir(), 'sync-lazy-results-')), 'proof.json')))
const scratch = mkdtempSync('/tmp/sync-lazy-engine-')
symlinkSync(resolve('node_modules'), join(scratch, 'node_modules'), 'dir')
const report = { source, scratch, capturedAt: new Date().toISOString(), inputHashes: {}, browser: null, ssr: null, failures: [], limitations: 'Real Chromium dynamic module fetch failure and React/KitScope. Synthetic authenticated provider client; no backend or JWT validation. SSR uses fresh Node child and a test-only module-evaluation counter inserted by esbuild; production source is unchanged.' }
const graph = bundle => {
	const outputs = Object.fromEntries(Object.entries(bundle.metafile.outputs).map(([path, meta]) => [resolve(path), meta]))
	const entry = Object.keys(outputs).find(path => outputs[path].entryPoint === '<stdin>')
	assert(entry, 'Missing proof entry')
	const initial = new Set()
	const visit = path => {
		if (initial.has(path)) return
		initial.add(path)
		for (const edge of outputs[path].imports) if (!edge.external && edge.kind !== 'dynamic-import') visit(resolve(edge.path))
	}
	visit(entry)
	const engine = Object.keys(outputs).find(path => outputs[path].entryPoint?.endsWith('/sync/collection.ts'))
	return { entry, engine, engineDynamic: !!engine && !initial.has(engine), outputs, staticInputs: [...new Set([...initial].flatMap(path => Object.keys(outputs[path].inputs)))] }
}
const compile = async platform => {
	const contents = platform === 'browser' ? `
import React from 'react';import {createRoot} from 'react-dom/client';
import {ConvexProviderWithAuth} from 'convex/react';
import {makeFunctionReference} from 'convex/server';
import {createKit} from './src/sync.ts';import {KitScope} from './src/react/kit-scope.ts';
import {failedEngineBrowser} from './test/fixture-sync/lazy-engine-proof.mjs';
failedEngineBrowser({React,createRoot,ConvexProviderWithAuth,createKit,KitScope,makeFunctionReference});`
		: `import {createKit} from './src/sync.ts';import {makeFunctionReference} from 'convex/server';import {ssrDeferral} from './test/fixture-sync/lazy-engine-proof.mjs';console.log(JSON.stringify(await ssrDeferral({createKit,makeFunctionReference})));`
	const options = {
		stdin: { contents, resolveDir: process.cwd() },
		plugins: [{ name: 'proof-source', setup(b) {
			b.onResolve({ filter: /^\.\/src\// }, args => ({ path: resolve(source, args.path.slice(6)) }))
			b.onLoad({ filter: /\/sync\/collection\.ts$/ }, args => ({ contents: 'globalThis.lazyEngineEvaluations=(globalThis.lazyEngineEvaluations??0)+1;\n' + readFileSync(args.path, 'utf8'), loader: 'ts' }))
		} }],
		nodePaths: [resolve('node_modules')], bundle: true, splitting: true, write: false, metafile: true,
		platform, format: 'esm', minify: true, outdir: join(scratch, platform),
		outExtension: { '.js': '.mjs' },
		define: { 'process.env.NODE_ENV': '"production"' },
	}
	if (platform === 'node') options.packages = 'external'
	const bundle = await build(options)
	for (const path of Object.keys(bundle.metafile.inputs)) if (!path.startsWith('node_modules/') && path !== '<stdin>') report.inputHashes[path] = createHash('sha256').update(readFileSync(resolve(path))).digest('hex')
	return { bundle, ...graph(bundle) }
}
try {
	const web = await compile('browser')
	report.browserGraph = { engineDynamic: web.engineDynamic, staticInputs: web.staticInputs, outputs: web.outputs }
	assert(web.engineDynamic, 'RED: browser graph has no separately loadable dynamic engine chunk')
	const browser = await chromium.launch({ headless: true })
	try {
		const context = await browser.newContext()
		const page = await context.newPage()
		const pageErrors = [], blocked = []
		page.on('pageerror', error => pageErrors.push(error.message))
		const files = new Map(web.bundle.outputFiles.map(file => ['/' + relative(dirname(web.entry), file.path), file.text]))
		const enginePath = '/' + relative(dirname(web.entry), web.engine)
		await context.route('https://lazy-proof.test/**', route => {
			const path = new URL(route.request().url()).pathname
			if (path === enginePath) { blocked.push(path); return route.fulfill({ status: 503, contentType: 'text/javascript', body: 'Engine intentionally unavailable' }) }
			if (files.has(path)) return route.fulfill({ contentType: 'text/javascript', body: files.get(path) })
			return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div><script type="module" src="/' + relative(dirname(web.entry), web.entry) + '"></script>' })
		})
		await page.goto('https://lazy-proof.test/')
		await page.waitForFunction(() => globalThis.lazyProof?.state?.().status === 'error' && globalThis.lazyProof.errors.length > 0, {}, { timeout: 10000 })
		const result = await page.evaluate(async () => {
			const proof = globalThis.lazyProof
			const state = proof.state()
			await proof.close()
			return { status: state.status, error: state.error?.message, errors: proof.errors, states: proof.states, unhandled: proof.unhandled, preloadError: proof.preloadError }
		})
		report.browser = { version: browser.version(), blocked, pageErrors, ...result }
		assert(blocked.length > 0, 'Engine request was not actually blocked')
		assert.equal(result.status, 'error', 'Failed engine silently left collection loading')
		assert(result.error, 'Collection error has no cause')
		assert(result.errors.length > 0, 'KitScope onError was not called')
		assert(result.states.some(state => state.status === 'error'), 'Mounted collection did not commit error state')
		assert.deepEqual(result.unhandled, [], 'Unhandled dynamic-import rejection')
		assert.deepEqual(pageErrors, [], 'Uncaught browser exception')
		await context.close()
	} finally { await browser.close() }
	const node = await compile('node')
	report.ssrGraph = { engineDynamic: node.engineDynamic, staticInputs: node.staticInputs, outputs: node.outputs }
	assert(node.engineDynamic, 'SSR graph statically imports engine')
	for (const file of node.bundle.outputFiles) { mkdirSync(dirname(file.path), { recursive: true }); writeFileSync(file.path, file.contents) }
	report.ssr = JSON.parse(execFileSync(process.execPath, [node.entry], { encoding: 'utf8', timeout: 15000 }).trim())
} catch (error) {
	report.failures.push(error.stack ?? String(error))
	process.exitCode = 1
} finally {
	mkdirSync(dirname(output), { recursive: true })
	writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
	console.log(JSON.stringify({ output, browser: report.browser, ssr: report.ssr, failures: report.failures }, null, 2))
}
