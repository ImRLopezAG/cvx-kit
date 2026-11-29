import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync, readdirSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const directory = mkdtempSync('/tmp/cvx-kit-packed-sync-')
function run(command, args, cwd) {
	return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 120000 })
}
run('bun', ['pm', 'pack', '--destination', directory, '--ignore-scripts'], root)
const tarball = readdirSync(directory).find((name) => name.endsWith('.tgz'))
assert.ok(tarball)
writeFileSync(
	join(directory, 'package.json'),
	JSON.stringify({
		private: true,
		type: 'module',
		dependencies: {
			'cvx-kit': `file:./${tarball}`,
			convex: '1.51.0',
			'convex-helpers': '0.1.137',
			'@tanstack/db': '1.0.0-rc.1.5',
			'@tanstack/convex-db-collection': '1.0.0-rc.1.5',
			typescript: '7.0.2',
			'@types/node': '26.6.11',
		},
	}),
)
run('bun', ['install', '--ignore-scripts'], directory)
cpSync(join(root, 'test/fixture-packed-sync/consumer.ts'), join(directory, 'consumer.ts'))
cpSync(
	join(root, 'test/fixture-packed-sync/sync-manifest.generated.ts'),
	join(directory, 'sync-manifest.generated.ts'),
)
mkdirSync(join(directory, 'convex'))
writeFileSync(join(directory, 'convex/tasks.ts'), "export {browse,list,page} from '../consumer'\n")
const generate = [
	'node_modules/cvx-kit/tools/sync-manifest/index.mjs',
	'convex',
	'--out',
	'sync-manifest.generated.ts',
]
run('bun', generate, directory)
run('bun', [...generate, '--check'], directory)
assert.match(readFileSync(join(directory, 'sync-manifest.generated.ts'), 'utf8'), /"tasks:browse"/)

writeFileSync(
	join(directory, 'tsconfig.json'),
	JSON.stringify({
		compilerOptions: {
			strict: true,
			skipLibCheck: true,
			module: 'esnext',
			moduleResolution: 'bundler',
			target: 'es2025',
			noEmit: true,
		},
		include: ['consumer.ts'],
	}),
)
run('bun', ['x', 'tsc', '-p', '.'], directory)
writeFileSync(
	join(directory, 'smoke.mjs'),
	"import {checkPersistence,createMemoryPersistence,createSync} from 'cvx-kit/sync'; import {createNodeSQLitePersistence} from 'cvx-kit/sync/node'; await checkPersistence(createMemoryPersistence()); const disk=createNodeSQLitePersistence(':memory:'); await checkPersistence(disk); await disk.close(); if(typeof createSync!=='function')throw Error('Missing createSync');\n",
)
run('node', ['smoke.mjs'], directory)
console.log(`Packed sync consumer and both driver entry points passed. Evidence: ${directory}`)
