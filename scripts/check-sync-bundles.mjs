import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const { build } = createRequire(import.meta.url)('esbuild')
for (const entry of [
	'cvx-kit',
	...['k', 'querying', 'relations', 'table', 'registration'].map((name) => `cvx-kit/${name}`),
]) {
	const result = await build({
		absWorkingDir: root,
		stdin: { contents: `import * as entry from '${entry}'; console.log(entry)`, resolveDir: root },
		bundle: true,
		write: false,
		platform: 'browser',
		format: 'esm',
		metafile: true,
		conditions: ['convex', 'module'],
	})
	for (const input of Object.keys(result.metafile.inputs))
		assert.doesNotMatch(input, /(?:^|\/)sync(?:\/|\.)|@tanstack/)
	for (const input of Object.keys(result.metafile.inputs))
		assert.doesNotMatch(input, /sync\/testing/)
	console.log(`${entry}: no sync or TanStack modules`)
}
const client = await build({
	absWorkingDir: root,
	stdin: {
		contents: "import {kitCollection} from 'cvx-kit/sync'; console.log(kitCollection)",
		resolveDir: root,
	},
	bundle: true,
	write: false,
	platform: 'browser',
	format: 'esm',
	metafile: true,
})
for (const input of Object.keys(client.metafile.inputs))
	assert.doesNotMatch(input, /node:sqlite|convex\/react|react\/|sync\/testing/)
console.log('cvx-kit/sync: browser bundle has no Node SQLite or React runtime')

const testing = await build({
	absWorkingDir: root,
	stdin: {
		contents: "import {testKit} from 'cvx-kit/sync/testing'; console.log(testKit)",
		resolveDir: root,
	},
	bundle: true,
	write: false,
	platform: 'browser',
	format: 'esm',
	metafile: true,
})
assert.ok(Object.keys(testing.metafile.inputs).some((input) => /sync\/testing/.test(input)))
for (const input of Object.keys(testing.metafile.inputs))
	assert.doesNotMatch(input, /node:|expo-sqlite|convex\/react|react\/|vitest|vite-plus/)
console.log('cvx-kit/sync/testing: standalone memory helper, no React or test-runner runtime')

for (const entry of ['src/sync.ts']) {
	const result = await build({
		absWorkingDir: root,
		entryPoints: [entry],
		outdir: '/tmp/cvx-kit-sync-runtime-graph',
		bundle: true,
		splitting: true,
		write: false,
		platform: 'browser',
		format: 'esm',
		metafile: true,
	})
	for (const output of Object.values(result.metafile.outputs))
	for (const [input, contribution] of Object.entries(output.inputs)) {
		if (!contribution.bytesInOutput) continue
		assert.doesNotMatch(
			input,
			/src\/(?:table|relations|registration)(?:\/|\.)|src\/querying\/(?!shared\/)|src\/sync\/testing|convex\/dist\/esm\/server\/impl|node:sqlite/,
		)
	}
	console.log(`${entry}: no server execution, registry, table or storage runtime`)
}

const portable = await build({
	absWorkingDir: root,
	entryPoints: ['src/filters.ts'],
	bundle: true,
	write: false,
	platform: 'browser',
	format: 'esm',
	metafile: true,
})
for (const input of Object.keys(portable.metafile.inputs))
	assert.doesNotMatch(
		input,
		/convex\/dist\/esm\/server\/|src\/sync\/|@tanstack|src\/(?:table|relations|registration)(?:\/|\.)/,
	)
console.log('Portable filters: no Convex server or sync runtime imports')

for (const [condition, platform, excluded] of [
	['browser', 'browser', /node:|expo-sqlite|auto-node|auto-native|sync\/node/],
	['react-native', 'neutral', /node:|sync\/browser|auto-browser|sync\/node/],
	['node', 'node', /expo-sqlite|sync\/browser|auto-browser|auto-native/],
	[
		'default',
		'neutral',
		/node:|expo-sqlite|sync\/browser|sync\/node|auto-browser|auto-native|auto-node/,
	],
]) {
	const result = await build({
		absWorkingDir: root,
		stdin: {
			contents: "import {autoAdapter} from 'cvx-kit/sync/auto'; console.log(autoAdapter)",
			resolveDir: root,
		},
		bundle: true,
		write: false,
		format: 'esm',
		platform,
		conditions: condition === 'default' ? [] : [condition],
		external: ['expo-sqlite'],
		metafile: true,
		minify: true,
	})
	for (const input of Object.keys(result.metafile.inputs)) {
		assert.doesNotMatch(input, excluded)
		assert.doesNotMatch(input, /sync\/testing/)
	}
	for (const output of result.outputFiles)
		assert.doesNotMatch(
			output.text,
			condition === 'react-native'
				? /node:sqlite|indexedDB/
				: condition === 'node'
					? /expo-sqlite|indexedDB/
					: condition === 'browser'
						? /node:sqlite|expo-sqlite/
						: /node:sqlite|expo-sqlite|indexedDB/,
		)
	console.log(
		`sync/auto ${condition}: isolated platform bundle, ${result.outputFiles[0].contents.length} bytes minified`,
	)
}

// Follow only static edges: deferred chunks must not hide an eager engine import.
for (const [label, entries] of [
	['source', ['src/sync.ts', 'src/sync/browser.ts', 'src/react/kit-scope.ts']],
	['packed', ['dist/sync.mjs', 'dist/sync/browser.mjs', 'dist/react/kit-scope.mjs']],
]) {
	const stub = await build({
		absWorkingDir: root,
		entryPoints: entries,
		outdir: '/tmp/cvx-kit-static-graph/' + label,
		bundle: true,
		splitting: true,
		write: false,
		platform: 'browser',
		format: 'esm',
		metafile: true,
		minify: true,
		define: { 'process.env.NODE_ENV': '"production"' },
	})
	const outputs = stub.metafile.outputs
	function staticGraph(entry) {
		const seen = new Set()
		const visit = (path) => {
			if (seen.has(path)) return
			seen.add(path)
			for (const edge of outputs[path].imports)
				if (edge.kind !== 'dynamic-import' && !edge.external) visit(edge.path)
		}
		visit(entry)
		return [...seen]
	}
	for (const [entry, output] of Object.entries(outputs)) {
		if (!output.entryPoint || !entries.includes(output.entryPoint)) continue
		const graph = staticGraph(entry)
		const inputs = graph.flatMap(path => Object.keys(outputs[path].inputs))
		for (const input of inputs)
			assert.doesNotMatch(input, /(?:src|dist)\/sync\/(?:collection|delivery|journal|ledger|browser-engine|transactional)\.(?:ts|mjs)/, 'The declaration entry must defer the engine')
		const browser = /sync\/browser\./.test(output.entryPoint)
		const scope = /kit-scope\./.test(output.entryPoint)
		if (browser || scope)
			for (const input of inputs) assert.doesNotMatch(input, /@tanstack/, 'Adapter and scope entries must exclude TanStack')
		const bytes = graph.reduce((total, path) => total + outputs[path].bytes, 0)
		// Measured static closures include peer code: core/fences and opt-in trace exports ~202 KB, React scope ~28 KB, adapter ~3 KB.
		// Native display shares the cursor controller with the deferred engine.
		const budget = browser ? 4000 : scope ? 30208 : 204800
		assert.ok(bytes <= budget, `Static declaration graph ${bytes} exceeds ${budget} byte budget`)
		console.log(`${output.entryPoint}: static graph ${bytes}/${budget} bytes, engine excluded${browser || scope ? ', TanStack excluded' : ', real TanStack core retained'}`)
	}
}
