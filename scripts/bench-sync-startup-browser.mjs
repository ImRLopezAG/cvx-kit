// node scripts/bench-sync-startup-browser.mjs --correctness --out /tmp/sync/startup-proof.json
// Timing requires an explicit quiet window: --samples 30 --rtt 0 (also 1/80).
import { createHash } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname, relative } from 'node:path'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'
const { build } = createRequire(import.meta.url)('esbuild')
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name)+1] : fallback
const source = resolve(arg('--source','src'))
const correctness = process.argv.includes('--correctness')
const allowUnused = process.argv.includes('--allow-unused')
const failures = []
const samples = Number(arg('--samples', correctness ? '1' : '30'))
const rtt = Number(arg('--rtt','0'))
const output = resolve(arg('--out','/tmp/sync/startup-benchmark.json'))
if (!Number.isInteger(samples)|| samples < (correctness ? 1 : 30)||!Number.isFinite(rtt)||rtt<0) throw Error('Require >=30 timing samples (or --correctness) and nonnegative RTT')
const inputHashes = {}
const bundles = {}
for (const mode of ['kit','hooks','hooks-declared','sync-entry']) {
	const kitImports = mode !== 'hooks'
	const contents = mode === 'sync-entry' ? `import * as sync from './src/sync.ts';globalThis.syncEntry=sync;`
		: `import React from 'react';import {createRoot} from 'react-dom/client';
import {ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery} from 'convex/react';
import {makeFunctionReference} from 'convex/server';
import {startupBrowser} from './test/fixture-sync/bench-startup-browser.mjs';
${kitImports ? `import {useLiveQuery} from '@tanstack/react-db';import {createKit} from './src/sync.ts';import {indexedDbAdapter} from './src/sync/browser.ts';import {KitScope} from './src/react/kit-scope.ts';` : ''}
globalThis.startupDone=startupBrowser({React,createRoot,ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,makeFunctionReference${kitImports ? ',useLiveQuery,createKit,indexedDbAdapter,KitScope' : ''}},globalThis.startupOptions).then(result=>globalThis.startupResult=result).catch(error=>{globalThis.startupError=String(error);throw error});`
	const bundle = await build({
		stdin:{contents,resolveDir:process.cwd(),sourcefile:'startup-'+mode+'.js'},
		plugins:[{name:'source',setup(b){b.onResolve({filter:/^\.\/src\//},args=>({path:resolve(source,args.path.slice(6))}))}}],
		nodePaths:[resolve('node_modules')],bundle:true,write:false,metafile:true,platform:'browser',format:'iife',minify:true,
		define:{'process.env.NODE_ENV':'"production"'},
		banner:{js:'globalThis.startupTrace.push({type:"bundleEvaluationStart",at:performance.now()});'},
		footer:{js:'globalThis.startupTrace.push({type:"bundleEvaluationEnd",at:performance.now()});'},
	})
	const code = bundle.outputFiles[0].text
	const contributions = Object.entries(Object.values(bundle.metafile.outputs)[0].inputs)
		.map(([path, {bytesInOutput}]) => ({path, bytes:bytesInOutput}))
		.sort((a,b)=>b.bytes-a.bytes)
	bundles[mode] = {code,bytes:Buffer.byteLength(code),sha256:createHash('sha256').update(code).digest('hex'),contributions}
	for (const path of Object.keys(bundle.metafile.inputs)) {
		if (!path.startsWith('node_modules/') && !path.startsWith('startup-')) {
			const absolute = resolve(path)
			inputHashes[relative(process.cwd(),absolute)] = createHash('sha256').update(readFileSync(absolute)).digest('hex')
		}
	}
}
const browser = await chromium.launch({headless:true})
const observations = []
try {
	const context = await browser.newContext()
	let options
	await context.route('https://startup.test/**',route=> {
		const url = new URL(route.request().url())
		if (url.pathname.endsWith('.js')) return route.fulfill({contentType:'text/javascript',body:bundles[url.pathname.slice(1,-3)].code,headers:{'cache-control':'no-store'}})
		return route.fulfill({contentType:'text/html',body:`<!doctype html><div id="root"></div><script>globalThis.startupTrace=[];globalThis.startupOptions=${JSON.stringify(options)};startupTrace.push({type:'scriptRequestStart',at:performance.now()});</script><script src="/${options.mode}.js"></script><script>startupTrace.push({type:'scriptComplete',at:performance.now()});</script>`})
	})
	const run = async (mode,name) => {
		options = {mode,rtt,name}
		const page = await context.newPage()
		const errors = []
		page.on('pageerror',e=>errors.push(e.message))
		await page.goto('https://startup.test/')
		await page.waitForFunction(()=>globalThis.startupResult||globalThis.startupError||globalThis.syncEntry,{},{timeout:20000})
		const result = await page.evaluate(()=>({...globalThis.startupResult,error:globalThis.startupError,trace:globalThis.startupResult?.trace??globalThis.startupTrace}))
		await page.close()
		if (errors.length||result.error) throw Error(JSON.stringify({mode,errors,result}))
		return result
	}
	for (let i=0;i<samples;i++) {
		// Alternate order to reduce directional warm-process bias; every page has cold modules.
		for (const mode of i%2 ? ['hooks-declared','hooks','kit'] : ['kit','hooks','hooks-declared']) {
			const name = 'startup-'+mode+'-'+i
			await run(mode,name) // seed storage with a completed real SDK query, excluded from samples
			const result = await run(mode,name)
			const trace = result.trace.slice(0,result.beforeCleanup)
			const mods = trace.flatMap(t=>t.mods??[])
			const unused = mods.filter(m=>m.type==='Add' && m.path!=='sales:getSetup')
			if (unused.length) failures.push({mode,sample:i,reason:'Unused declaration subscribed',unused})
			if (trace.filter(t=>t.type==='Authenticate').length<2) throw Error('Missing native forced Authenticate')
			if (!trace.some(t=>t.type==='tokenRequest'&&t.forceRefreshToken) || !trace.some(t=>t.type==='tokenRequest'&&!t.forceRefreshToken)) throw Error('Missing provider initial/forced token requests')
			const at = type => trace.find(t=>t.type===type)?.at
			const first = result.frames.find(f=>f.count)?.at
			const live = result.frames.find(f=>f.count&&(mode!=='kit'||f.status==='live'))?.at
			const saved = result.frames.find(f=>f.count&&f.status==='historical')?.at
			observations.push({mode,...result,metrics:{
				firstAuthenticate:at('Authenticate'),firstRows:first,liveRows:live,savedRows:saved,
				firstMount:result.frames[0]?.at,snapshotReadStart:at('IDB:read:start'),snapshotReadEnd:at('IDB:read:end'),
				rowsAfterAuthenticate:first-at('Authenticate'),
				rowsAfterRender:first-at('renderStart'),snapshotReadAfterRender:at('IDB:read:start')-at('renderStart'),
				snapshotReadAfterMount:at('IDB:read:start')-result.frames[0]?.at,
				bundleParseLoad:at('bundleEvaluationStart')-at('scriptRequestStart'),
				bundleEvaluation:at('bundleEvaluationEnd')-at('bundleEvaluationStart'),
				moduleInitialization:at('clientStart')-at('bundleEvaluationStart'),
				declarations:at('declarationsEnd')-at('declarationsStart'),
			},subscriptions:{adds:mods.filter(m=>m.type==='Add').length,removes:mods.filter(m=>m.type==='Remove').length,unusedAdds:unused.length}})
		}
		const entry = await run('sync-entry','unused')
		const at = type=>entry.trace.find(t=>t.type===type).at
		observations.push({mode:'sync-entry',...entry,metrics:{bundleParseLoad:at('bundleEvaluationStart')-at('scriptRequestStart'),bundleEvaluation:at('bundleEvaluationEnd')-at('bundleEvaluationStart')}})
	}
	await context.close()
	const stats = values=>{ const v=values.filter(Number.isFinite).sort((a,b)=>a-b);return {n:v.length,p50:v[Math.ceil(v.length*.5)-1]??null,p99:v[Math.ceil(v.length*.99)-1]??null} }
	const summary = Object.fromEntries(Object.keys(bundles).map(mode=> {
		const cells = observations.filter(o=>o.mode===mode)
		return [mode,{...Object.fromEntries([...new Set(cells.flatMap(c=>Object.keys(c.metrics)))].map(key=>[key,stats(cells.map(c=>c.metrics[key]))])),savedFirst:cells.filter(c=>c.metrics.savedRows<c.metrics.liveRows).length}]
	}))
	const report={capturedAt:new Date().toISOString(),correctness,samples,rtt,source,inputHashes,bundles:Object.fromEntries(Object.entries(bundles).map(([mode,{bytes,sha256,contributions}])=>[mode,{bytes,sha256,contributions}])),browser:browser.version(),summary,failures,observations,limitations:[
		'Bundled/minified production React, native Convex SDK/provider, TanStack and IndexedDB. Controlled protocol peer; no Convex backend, WorkOS calls, JWT verification or real network.',
		'Page performance.now is relative to navigationStart. Separate pages have cold JS modules, same browser process, and warm storage seeded by an excluded full SDK/provider run. Hooks has no kit imports; hooks-declared mirrors the application switch that still constructs five kit collections.',
		'Bundle parse/load includes routed in-memory script fetch, browser parse/compile and dispatch before the first bundle statement; it is an upper bound, not isolated V8 parse cost. Evaluation is first-to-last bundle statement and includes synchronous application declarations/render scheduling. Sync-entry retains all exports to measure the entry dependency graph separately.',
		'RTT uses browser timers (microtasks at zero), plus half-RTT socket opening. First token is cached; forced refresh returns a distinct synthetic token. No token values retained. Layout effects measure committed rows, not physical paint. p99 at n=30 is maximum.',
		'Unused collections are only declared: no size/toArray/preload/state probes. Add/Remove counts are captured before cleanup and asserted to exclude unused query paths. Correctness-mode measurements are diagnostic only; use a quiet window for timing claims.',
	]}
	mkdirSync(dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2)+'\n')
	console.log(JSON.stringify({output,summary,failures},null,2))
	if(failures.length&&!allowUnused) process.exitCode=1
} finally { await browser.close() }
