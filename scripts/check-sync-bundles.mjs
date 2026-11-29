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
