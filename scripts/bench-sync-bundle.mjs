// Comparable single-entry browser bundles. Extract old src to /tmp first.
// node scripts/bench-sync-bundle.mjs /tmp/sync/phase11-rc8-src /tmp/sync/phase11-baseline-src /tmp/sync/phase11-bundles.json
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { resolve, dirname, relative, join } from 'node:path'
import { writeFileSync, mkdirSync, realpathSync, mkdtempSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
const { build } = createRequire(import.meta.url)('esbuild')
const [oldSource, newSource, out = join(mkdtempSync(join(tmpdir(), 'sync-bundle-results-')), 'bundles.json')] = process.argv.slice(2)
if (!oldSource || !newSource) throw new Error('Supply old and new src directories')
const common = `import React from 'react';import {ConvexReactClient,ConvexProviderWithAuth,useQuery} from 'convex/react';import {useLiveQuery} from '@tanstack/react-db';globalThis.fixture={React,ConvexReactClient,ConvexProviderWithAuth,useQuery,useLiveQuery};`
const results = {}
for (const [name, source, gate] of [
	['plain', null, false],
	['rc8', oldSource, false],
	['currentSameEntry', newSource, false],
	['currentWithGate', newSource, true],
]) {
	let contents = common
	if (source) {
		contents += `import {createKit} from ${JSON.stringify(resolve(source, 'sync.ts'))};import {indexedDbAdapter} from ${JSON.stringify(resolve(source, 'sync/browser.ts'))};Object.assign(globalThis.fixture,{createKit,indexedDbAdapter});`
		if (gate)
			contents += `import {KitScope} from ${JSON.stringify(resolve(source, 'react/kit-scope.ts'))};Object.assign(globalThis.fixture,{KitScope});`
	}
	const result = await build({
		stdin: { contents, resolveDir: process.cwd() },
		nodePaths: [resolve('node_modules')],
		bundle: true,
		write: false,
		minify: true,
		metafile: true,
		platform: 'browser',
		format: 'esm',
		define: { 'process.env.NODE_ENV': '"production"' },
	})
	const bytes = result.outputFiles[0].contents
	const inputs = Object.values(result.metafile.outputs)
		.flatMap((output) =>
			Object.entries(output.inputs).map(([path, data]) => ({ path, bytes: data.bytesInOutput })),
		)
		.sort((a, b) => b.bytes - a.bytes)
	results[name] = {
		bytes: bytes.length,
		gzip: gzipSync(bytes).length,
		inputs,
		metafile: result.metafile,
	}
}
const normalized = (source) => {
	const root = realpathSync(source === 'rc8' ? oldSource : newSource)
	return Object.fromEntries(
		results[source].inputs.map((item) => {
			const absolute = resolve(item.path)
			return [
				absolute.startsWith(root + '/') ? 'src/' + relative(root, absolute) : item.path,
				item.bytes,
			]
		}),
	)
}
const old = normalized('rc8'),
	current = normalized('currentSameEntry')
const attribution = [...new Set([...Object.keys(old), ...Object.keys(current)])]
	.map((path) => ({
		path,
		old: old[path] ?? 0,
		current: current[path] ?? 0,
		delta: (current[path] ?? 0) - (old[path] ?? 0),
	}))
	.filter((row) => row.delta !== 0)
	.sort((a, b) => b.delta - a.delta)
const document = {
	settings:
		'esbuild minified ESM, production React, same installed dependencies, one entry, source exports retained on globalThis; gzip per single bundle',
	oldSource: resolve(oldSource),
	newSource: resolve(newSource),
	results,
	attribution,
	deltas: {
		sameEntry: results.currentSameEntry.bytes - results.rc8.bytes,
		withGate: results.currentWithGate.bytes - results.rc8.bytes,
		withGateGzip: results.currentWithGate.gzip - results.rc8.gzip,
	},
}
mkdirSync(dirname(resolve(out)), { recursive: true })
writeFileSync(out, JSON.stringify(document, null, 2) + '\n')
console.log(
	JSON.stringify(
		{
			out,
			sizes: Object.fromEntries(
				Object.entries(results).map(([key, value]) => [
					key,
					{ bytes: value.bytes, gzip: value.gzip },
				]),
			),
			deltas: document.deltas,
			attribution: attribution.slice(0, 12),
		},
		null,
		2,
	),
)
