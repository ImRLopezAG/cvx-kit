import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync, readdirSync } from 'node:fs'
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
			'@tanstack/react-db': '1.0.0-rc.1.5',
			react: '19.3.1',
			typescript: '7.0.2',
			'@types/node': '26.6.11',
			'convex-test': '0.0.75',
		},
	}),
)
run('bun', ['install', '--ignore-scripts'], directory)
cpSync(join(root, 'test/fixture-packed-sync/consumer.ts'), join(directory, 'consumer.ts'))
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
	"import {checkPersistence,memoryAdapter,kitCollection} from 'cvx-kit/sync'; import {nodeAdapter} from 'cvx-kit/sync/node'; await checkPersistence(memoryAdapter()); const disk=nodeAdapter(':memory:'); await checkPersistence(disk); await disk.close(); if(typeof kitCollection!=='function')throw Error('Missing kitCollection');\n",
)
run('node', ['smoke.mjs'], directory)
writeFileSync(
	join(directory, 'roundtrip.ts'),
	`
import {convexTest} from 'convex-test'
import {schema,rename,list,refs} from './consumer'
import {kitCollection,memoryAdapter} from 'cvx-kit/sync'
const t=convexTest(schema,{'./tasks.ts':async()=>({rename,list}),'./_generated/server.ts':async()=>({})})
const id=await t.run(ctx=>ctx.db.insert('tasks',{title:'old'}))
let online=false
const listeners=new Set<()=>void>()
const client={query:(ref:any,args:any)=>t.query(ref,args),mutation:(ref:any,args:any)=>t.mutation(ref,args),onUpdate(ref:any,args:any,receive:any){void t.query(ref,args).then(receive);return ()=>{}},connectionState:()=>({isWebSocketConnected:online}),subscribeToConnectionState(fn:()=>void){listeners.add(fn);return ()=>listeners.delete(fn)}}
const adapter=memoryAdapter()
const options={auth:false,id:'tasks',scope:'fixture',adapter,query:refs.list,mutations:{rename:{mutation:refs.rename,optimistic:(a:any,tx:any)=>tx.update(a.id,(d:any)=>{d.title=a.title})}}}
const first=kitCollection({...options,client})
await first.preload()
const proposal=first.mutations.rename({id,title:'new'}).catch(e=>e)
await first.utils.flushWrites();await first.utils.close();await proposal
online=true
const second=kitCollection({...options,client})
await second.preload();await second.utils.flushWrites()
if((await t.run(ctx=>ctx.db.get(id)))?.title!=='new')throw Error('Packed native queue did not replay')
await second.utils.close()
`,
)
run('bun', ['roundtrip.ts'], directory)
console.log(`Packed sync consumer and both driver entry points passed. Evidence: ${directory}`)

for (const condition of ['node', 'browser', 'react-native']) {
	writeFileSync(
		join(directory, 'auto.mjs'),
		`import {autoAdapter} from 'cvx-kit/sync/auto'; const d=await autoAdapter({path:':memory:',fallback:'memory'}); if(d.backend!==${JSON.stringify(condition === 'node' ? 'node-sqlite' : 'memory')})throw Error('Wrong platform selection: '+d.backend); await d.close?.();`,
	)
	run('node', [`--conditions=${condition}`, 'auto.mjs'], directory)
}
const { createRequire } = await import('node:module')
const { build } = createRequire(import.meta.url)('esbuild')
for (const condition of ['browser', 'react-native', 'node', 'default']) {
	const result = await build({
		stdin: {
			contents:
				"import {autoAdapter} from 'cvx-kit/sync/auto'; console.log(autoAdapter)",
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
			contents: `import {autoAdapter} from 'cvx-kit/sync/auto';
			const database={async execAsync(){throw Error('locked')},async runAsync(){},async getFirstAsync(){return null},async withExclusiveTransactionAsync(){throw Error('locked')}};
			let rejected=false;try {const driver=await autoAdapter({database,path:':memory:',fallback:'memory'});await driver.close?.()}catch(error){if(error.reason!==${JSON.stringify(condition === 'react-native' ? 'unavailable' : 'unsupported')})throw error;rejected=true}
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

// The installed ESM package must preserve the engine import boundary after packing.
const lazyGraph = await build({
	stdin: {
		contents: "import {createKit,kitCollection} from 'cvx-kit/sync'; import {indexedDbAdapter} from 'cvx-kit/sync/browser'; console.log(createKit,kitCollection,indexedDbAdapter)",
		resolveDir: directory,
	},
	bundle: true,
	splitting: true,
	write: false,
	metafile: true,
	minify: true,
	platform: 'browser',
	format: 'esm',
	outdir: join(directory, 'split'),
})
const outputs = lazyGraph.metafile.outputs
const entry = Object.keys(outputs).find(path => outputs[path].entryPoint === '<stdin>')
assert.ok(entry, 'Packed ESM entry missing')
const seen = new Set()
function followStatic(path) {
	if (seen.has(path)) return
	seen.add(path)
	for (const edge of outputs[path].imports)
		if (!edge.external && edge.kind !== 'dynamic-import') followStatic(edge.path)
}
followStatic(entry)
for (const path of seen)
	for (const input of Object.keys(outputs[path].inputs))
		assert.doesNotMatch(input, /sync\/(?:collection|delivery|journal|ledger|browser-engine|transactional)\.mjs/)
assert.ok(Object.values(outputs).some(output => output.imports.some(edge => edge.kind === 'dynamic-import')), 'Packed ESM must retain dynamic imports')
console.log('Packed sync ESM static graph excludes the deferred engine and browser implementation.')
