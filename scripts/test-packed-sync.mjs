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

for (const condition of ['node', 'browser', 'react-native']) {
	writeFileSync(
		join(directory, 'auto.mjs'),
		`import {createPersistence} from 'cvx-kit/sync/auto'; const d=await createPersistence({path:':memory:',fallback:'memory'}); if(d.backend!==${JSON.stringify(condition === 'node' ? 'node-sqlite' : 'memory')})throw Error('Wrong platform selection: '+d.backend); await d.close?.();`,
	)
	run('node', [`--conditions=${condition}`, 'auto.mjs'], directory)
}
const { createRequire } = await import('node:module')
const { build } = createRequire(import.meta.url)('esbuild')
for (const condition of ['browser', 'react-native', 'node', 'default']) {
	const result = await build({
		stdin: {
			contents:
				"import {createPersistence} from 'cvx-kit/sync/auto'; console.log(createPersistence)",
			resolveDir: directory,
		},
		bundle: true,
		write: false,
		platform: condition === 'node' ? 'node' : 'neutral',
		conditions: condition === 'default' ? [] : [condition],
		external: ['expo-sqlite'],
		format: 'esm',
		metafile: true,
	})
	assert.ok(
		Object.keys(result.metafile.inputs).some((name) =>
			name.includes(
				'auto-' +
					{ browser: 'browser', 'react-native': 'native', node: 'node', default: 'default' }[
						condition
					],
			),
		),
	)
	const handleCheck = await build({
		stdin: {
			contents: `import {createPersistence} from 'cvx-kit/sync/auto';
			const database={async execAsync(){throw Error('locked')},async runAsync(){},async getFirstAsync(){return null},async withExclusiveTransactionAsync(){throw Error('locked')}};
			let rejected=false;try {const driver=await createPersistence({database,path:':memory:',fallback:'memory'});await driver.close?.()}catch(error){if(error.reason!==${JSON.stringify(condition === 'react-native' ? 'unavailable' : 'unsupported')})throw error;rejected=true}
			if(!rejected)throw Error('Supplied handle ignored under ${condition}');`,
			resolveDir: directory,
		},
		bundle: true,
		write: false,
		platform: condition === 'node' ? 'node' : 'neutral',
		conditions: condition === 'default' ? [] : [condition],
		external: ['expo-sqlite'],
		format: 'esm',
	})
	const handlePath = `auto-handle-${condition}.mjs`
	writeFileSync(join(directory, handlePath), handleCheck.outputFiles[0].text)
	run('node', [handlePath], directory)
}
console.log('Packed auto consumers resolved browser, react-native, node and default conditions.')
