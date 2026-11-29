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
	console.log(`${entry}: no sync or TanStack modules`)
}
const client = await build({
	absWorkingDir: root,
	stdin: {
		contents: "import {createSync} from 'cvx-kit/sync'; console.log(createSync)",
		resolveDir: root,
	},
	bundle: true,
	write: false,
	platform: 'browser',
	format: 'esm',
	metafile: true,
})
for (const input of Object.keys(client.metafile.inputs))
	assert.doesNotMatch(input, /node:sqlite|convex\/react|react\//)
console.log('cvx-kit/sync: browser bundle has no Node SQLite or React runtime')

for (const entry of ['src/sync.ts', 'test/fixture-sync/sync-manifest.generated.ts']) {
	const result = await build({
		absWorkingDir: root,
		entryPoints: [entry],
		bundle: true,
		write: false,
		platform: 'browser',
		format: 'esm',
		metafile: true,
	})
	for (const [input, contribution] of Object.entries(
		Object.values(result.metafile.outputs)[0].inputs,
	)) {
		if (!contribution.bytesInOutput) continue
		assert.doesNotMatch(
			input,
			/src\/(?:table|relations|registration)(?:\/|\.)|src\/querying\/(?!shared\/)|convex\/dist\/esm\/server\/impl|node:sqlite/,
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
console.log('Portable filters and manifest: no Convex server or sync runtime imports')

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
			contents:
				"import {createPersistence} from 'cvx-kit/sync/auto'; console.log(createPersistence)",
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
	for (const input of Object.keys(result.metafile.inputs)) assert.doesNotMatch(input, excluded)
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
