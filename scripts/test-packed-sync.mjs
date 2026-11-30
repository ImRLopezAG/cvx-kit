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
			'@tanstack/react-db': '1.0.0-rc.1.5',
			react: '19.3.1',
			'@tanstack/convex-db-collection': '1.0.0-rc.1.5',
			typescript: '7.0.2',
			'@types/node': '26.6.11',
			'convex-test': '0.0.75',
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
writeFileSync(
	join(directory, 'convex/tasks.ts'),
	"export {browse,list,page,ownedRename} from '../consumer'\n",
)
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
writeFileSync(
	join(directory, 'roundtrip.ts'),
	`
import {convexTest} from 'convex-test'
import {schema,ownedRename,list,api} from './consumer'
import {tableMutationMetadata} from 'cvx-kit/querying'
import {unsafeTrustGeneratedSyncManifest} from 'cvx-kit/filters'
import {createSync,createMemoryPersistence} from 'cvx-kit/sync'
const t=convexTest(schema,{'./tasks.ts':async()=>({ownedRename,list}),'./_generated/server.ts':async()=>({})})
const id=await t.run(ctx=>ctx.db.insert('tasks',{title:'old',status:'open'}))
let online=false
const listeners=new Set<()=>void>()
const client={query:(ref:any,args:any)=>t.query(ref,args),mutation:(ref:any,args:any)=>t.mutation(ref,args),onUpdate(ref:any,args:any,receive:any){void t.query(ref,args).then(receive);return ()=>{}},connectionState:()=>({isWebSocketConnected:online}),subscribeToConnectionState(fn:()=>void){listeners.add(fn);return ()=>listeners.delete(fn)}}
const persistence=createMemoryPersistence(),manifest=unsafeTrustGeneratedSyncManifest({'tasks:ownedRename':(await tableMutationMetadata(ownedRename))!})
const first=createSync({client,scope:'fixture',persistence,manifest})
const proposal=first.mutation(api.tasks.ownedRename,{id,title:'new'}).catch(e=>e)
await first.flushWrites();await first.close();await proposal
const second=createSync({client,scope:'fixture',persistence,manifest})
online=true;listeners.forEach(fn=>fn());await second.flushWrites()
if((await t.run(ctx=>ctx.db.get(id)))?.title!=='new')throw Error('Packed owned queue did not replay')
if((await t.run(ctx=>ctx.db.query('syncReceipts').collect())).length!==1)throw Error('Missing packed receipt')
await second.close()
`,
)
run('bun', ['roundtrip.ts'], directory)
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
