// node scripts/bench-sync-startup-browser.mjs --correctness --out /tmp/sync/startup-proof.json
// Timing requires an explicit quiet window: --samples 30 --rtt 0 (also 20/80).
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve, dirname, relative, join } from 'node:path'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'
if (process.argv.includes('--accord')) {
	await import('./bench-sync-accord-browser.mjs')
	process.exit(process.exitCode ?? 0)
}
const { build } = createRequire(import.meta.url)('esbuild')
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name)+1] : fallback
const source = resolve(arg('--source','src'))
const correctness = process.argv.includes('--correctness')
const allowUnused = process.argv.includes('--allow-unused')
const assertBudget = process.argv.includes('--assert-startup-budget')
if (assertBudget && correctness) throw Error('Timing budget assertions require a quiet >=30-sample run')
const failures = []
const samples = Number(arg('--samples', correctness ? '1' : '30'))
const rtt = Number(arg('--rtt','0'))
const output = resolve(arg('--out',join(mkdtempSync(join(tmpdir(), 'sync-startup-results-')), 'benchmark.json')))
if (!Number.isInteger(samples)|| samples < (correctness ? 1 : 30)||!Number.isFinite(rtt)||rtt<0) throw Error('Require >=30 timing samples (or --correctness) and nonnegative RTT')
const inputHashes = {}
const bundles = {}
const served = new Map()
const modes = ['kit','hooks','hooks-react-db','hooks-core','hooks-declared','sync-entry']
for (const mode of modes) {
	const kitImports = mode === 'kit' || mode === 'hooks-declared'
	const retain = mode === 'hooks-react-db' ? `import {useLiveQuery} from '@tanstack/react-db';globalThis.retainedImport=useLiveQuery;` : mode === 'hooks-core' ? `import {createCollection} from '@tanstack/db';globalThis.retainedImport=createCollection;` : ''
	const contents = mode === 'sync-entry' ? `import * as sync from './src/sync.ts';globalThis.syncEntry=sync;globalThis.startupTrace.push({type:'entryModuleReady',at:performance.now()});`
		: `${retain}import React from 'react';import {createRoot} from 'react-dom/client';
import {ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery} from 'convex/react';
import {makeFunctionReference} from 'convex/server';
import {startupBrowser} from './test/fixture-sync/bench-startup-browser.mjs';
${kitImports ? `import {useLiveQuery} from '@tanstack/react-db';import {createKit} from './src/sync.ts';import {indexedDbAdapter} from './src/sync/browser.ts';import {KitScope} from './src/react/kit-scope.ts';` : ''}
globalThis.startupDone=startupBrowser({React,createRoot,ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,makeFunctionReference${kitImports ? ',useLiveQuery,createKit,indexedDbAdapter,KitScope' : ''}},globalThis.startupOptions).then(result=>globalThis.startupResult=result).catch(error=>{globalThis.startupError=String(error);throw error});globalThis.startupTrace.push({type:'entryModuleReady',at:performance.now()});`
	const bundle = await build({
		stdin:{contents,resolveDir:process.cwd(),sourcefile:'startup-'+mode+'.js'},
		plugins:[{name:'source',setup(b){b.onResolve({filter:/^\.\/src\//},args=>({path:resolve(source,args.path.slice(6))}))}}],
		nodePaths:[resolve('node_modules')],bundle:true,write:false,metafile:true,platform:'browser',format:'esm',splitting:true,minify:true,
		outdir:resolve('/tmp/sync/startup-esm',mode),entryNames:'entry',chunkNames:'chunks/[name]-[hash]',
		define:{'process.env.NODE_ENV':'"production"'},
		banner:{js:'globalThis.startupTrace.push({type:"moduleEvaluationStart",url:import.meta.url,at:performance.now()});'},
		footer:{js:'globalThis.startupTrace.push({type:"moduleEvaluationEnd",url:import.meta.url,at:performance.now()});'},
	})
	const outputs = Object.fromEntries(Object.entries(bundle.metafile.outputs).map(([path, meta]) => [resolve(path),meta]))
	const entryPath = Object.keys(outputs).find(path=>outputs[path].entryPoint?.startsWith('startup-'))
	if (!entryPath) throw Error('Missing entry output for '+mode)
	const staticPaths = new Set()
	const walk = path => {
		if (staticPaths.has(path)) return
		staticPaths.add(path)
		for (const edge of outputs[path].imports) if (edge.kind !== 'dynamic-import' && !edge.external) walk(resolve(edge.path))
	}
	walk(entryPath)
	const files = bundle.outputFiles.map(file => {
		const meta = outputs[file.path]
		const path = relative(dirname(entryPath),file.path)
		served.set('/'+mode+'/'+path,file.text)
		return {path,bytes:file.contents.length,gzipBytes:gzipSync(file.contents).length,
			sha256:createHash('sha256').update(file.contents).digest('hex'),static:staticPaths.has(file.path),
			imports:meta.imports.map(edge=>({path:relative(dirname(entryPath),resolve(edge.path)),kind:edge.kind,external:edge.external??false})),
			inputs:Object.entries(meta.inputs).map(([path,{bytesInOutput}])=>({path,bytes:bytesInOutput})).sort((a,b)=>b.bytes-a.bytes)}
	})
	const sum = (items,key)=>items.reduce((total,file)=>total+file[key],0)
	const initial = files.filter(file=>file.static)
	bundles[mode] = {entry:relative(dirname(entryPath),entryPath),bytes:sum(files,'bytes'),gzipBytes:sum(files,'gzipBytes'),
		entryBytes:files.find(file=>file.path===relative(dirname(entryPath),entryPath)).bytes,
		staticBytes:sum(initial,'bytes'),staticGzipBytes:sum(initial,'gzipBytes'),
		dynamicBytes:sum(files.filter(file=>!file.static),'bytes'),files,
		staticInputs:[...new Set(initial.flatMap(file=>file.inputs.map(input=>input.path)))],
		dynamicInputs:[...new Set(files.filter(file=>!file.static).flatMap(file=>file.inputs.map(input=>input.path)))]}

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
		if (url.pathname.endsWith('.js')) {
			const body=served.get(url.pathname)
			if (body===undefined) return route.fulfill({status:404,body:'Unknown chunk'})
			return route.fulfill({contentType:'text/javascript',body,headers:{'cache-control':'no-store'}})
		}
		return route.fulfill({contentType:'text/html',body:`<!doctype html><div id="root"></div><script>globalThis.startupTrace=[];globalThis.startupOptions=${JSON.stringify(options)};startupTrace.push({type:'scriptRequestStart',at:performance.now()});</script><script type="module" src="/${options.mode}/${bundles[options.mode].entry}"></script>`})
	})
	const run = async (mode,name) => {
		options = {mode,rtt,name}
		const page = await context.newPage()
		const errors = []
		page.on('pageerror',e=>errors.push(e.message))
		await page.goto('https://startup.test/')
		await page.waitForFunction(()=>globalThis.startupResult||globalThis.startupError||globalThis.syncEntry,{},{timeout:20000})
		const result = await page.evaluate(()=>({...globalThis.startupResult,error:globalThis.startupError,trace:globalThis.startupResult?.trace??globalThis.startupTrace,resources:performance.getEntriesByType('resource').map(({name,startTime,responseEnd,transferSize})=>({name,startTime,responseEnd,transferSize}))}))
		await page.close()
		if (errors.length||result.error) throw Error(JSON.stringify({mode,errors,result}))
		return result
	}
	for (let i=0;i<samples;i++) {
		// Alternate order to reduce directional warm-process bias; every page has cold modules.
		for (const mode of (i%2 ? modes.slice(0,-1).toReversed() : modes.slice(0,-1))) {
			const name = 'startup-'+mode+'-'+i
			await run(mode,name) // seed storage with a completed real SDK query, excluded from samples
			const result = await run(mode,name)
			const trace = result.trace.slice(0,result.beforeCleanup)
			const mods = trace.flatMap(t=>t.mods??[])
			const unused = mods.filter(m=>m.type==='Add' && m.path!=='sales:getSetup')
			if (unused.length) failures.push({mode,sample:i,reason:'Unused declaration subscribed',unused})
			if (!trace.some(t=>t.type==='Authenticate'&&t.forceRefreshToken===false) || !trace.some(t=>t.type==='Authenticate'&&t.forceRefreshToken===true)) throw Error('Missing native initial/forced Authenticate wire messages')
			if (!trace.some(t=>t.type==='tokenRequest'&&t.forceRefreshToken) || !trace.some(t=>t.type==='tokenRequest'&&!t.forceRefreshToken)) throw Error('Missing provider initial/forced token requests')
			const at = type => trace.find(t=>t.type===type)?.at
			const first = result.frames.find(f=>f.count)?.at
			const live = result.frames.find(f=>f.count&&(mode!=='kit'||f.status==='live'))?.at
			const saved = result.frames.find(f=>f.count&&f.status==='historical')?.at
			const authenticated = result.frames.find(f=>f.authenticated)?.at
			observations.push({mode,...result,metrics:{
				firstAuthenticate:at('Authenticate'),forcedAuthenticate:trace.find(t=>t.type==='Authenticate'&&t.forceRefreshToken)?.at,committedAuthenticated:authenticated,firstRows:first,liveRows:live,savedRows:saved,
				savedLeadOverLive:live-saved,savedLeadOverCommittedAuth:authenticated-saved,
				firstMount:result.frames[0]?.at,snapshotReadStart:at('IDB:read:start'),snapshotReadEnd:at('IDB:read:end'),
				rowsAfterAuthenticate:first-at('Authenticate'),
				rowsAfterRender:first-at('renderStart'),snapshotReadAfterRender:at('IDB:read:start')-at('renderStart'),
				snapshotReadAfterMount:at('IDB:read:start')-result.frames[0]?.at,
				bundleParseLoad:at('moduleEvaluationStart')-at('scriptRequestStart'),
				bundleEvaluation:at('entryModuleReady')-at('moduleEvaluationStart'),
				moduleInitialization:at('clientStart')-at('moduleEvaluationStart'),
				declarations:at('declarationsEnd')-at('declarationsStart'),
			},subscriptions:{adds:mods.filter(m=>m.type==='Add').length,removes:mods.filter(m=>m.type==='Remove').length,unusedAdds:unused.length}})
		}
		const entry = await run('sync-entry','unused')
		const at = type=>entry.trace.find(t=>t.type===type).at
		observations.push({mode:'sync-entry',...entry,metrics:{bundleParseLoad:at('moduleEvaluationStart')-at('scriptRequestStart'),bundleEvaluation:at('entryModuleReady')-at('moduleEvaluationStart')}})
	}
	await context.close()
	const stats = values=>{ const v=values.filter(Number.isFinite).sort((a,b)=>a-b);return {n:v.length,p50:v[Math.ceil(v.length*.5)-1]??null,p99:v[Math.ceil(v.length*.99)-1]??null} }
	const summary = Object.fromEntries(Object.keys(bundles).map(mode=> {
		const cells = observations.filter(o=>o.mode===mode)
		return [mode,{...Object.fromEntries([...new Set(cells.flatMap(c=>Object.keys(c.metrics)))].map(key=>[key,stats(cells.map(c=>c.metrics[key]))])),savedFirst:cells.filter(c=>c.metrics.savedRows<c.metrics.liveRows).length,savedBeforeCommittedAuth:cells.filter(c=>c.metrics.savedRows<c.metrics.committedAuthenticated).length}]
	}))
	const comparisonToHooks = Object.fromEntries(Object.entries(summary).filter(([mode])=>mode!=='sync-entry').map(([mode,cell])=>[mode,Object.fromEntries(['firstAuthenticate','firstRows','bundleParseLoad','bundleEvaluation','moduleInitialization','committedAuthenticated'].map(metric=>[metric,cell[metric].p50-summary.hooks[metric].p50]))]))
	const startupBudget = {diagnosticOnly:correctness,limitMs:5,passed:comparisonToHooks.kit.firstAuthenticate<=5&&comparisonToHooks.kit.firstRows<=5,firstAuthenticateDelta:comparisonToHooks.kit.firstAuthenticate,firstRowsDelta:comparisonToHooks.kit.firstRows}
	if(assertBudget&&!startupBudget.passed) failures.push({reason:'Kit startup exceeds 5ms p50 budget vs hooks',...startupBudget})
	const report={harnessSha256:createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),comparisonToHooks,startupBudget,capturedAt:new Date().toISOString(),correctness,samples,rtt,source,inputHashes,bundles,browser:browser.version(),summary,failures,observations,limitations:[
		'Bundled/minified production React, native Convex SDK/provider, TanStack and IndexedDB. Controlled protocol peer; no Convex backend, WorkOS calls, JWT verification or real network.',
		'Page performance.now is relative to navigationStart. Separate pages have cold JS modules, same browser process, and warm storage seeded by an excluded full SDK/provider run. Hooks has no kit imports; hooks-react-db retains useLiveQuery and hooks-core retains createCollection; hooks-declared mirrors the application switch that still constructs five kit collections.',
		'Independent per-mode ESM split builds preserve dynamic imports. staticBytes/staticGzipBytes include entry and its recursive static dependencies; gzip is summed per served file. dynamicBytes excludes that static closure. Retained import attribution modes render plain hooks without constructing a kit.',
		'Bundle parse/load includes routed in-memory script fetch, browser parse/compile and dispatch before the first bundle statement; it is an upper bound, not isolated V8 parse cost. Evaluation is first evaluated module to entry body completion (dependency-inclusive, excluding later dynamic work) and includes synchronous application declarations/render scheduling. Sync-entry retains all exports to measure the entry dependency graph separately.',
		'RTT uses browser timers (microtasks at zero), plus half-RTT socket opening. First token is cached; forced refresh returns a distinct synthetic token. Authenticate/forcedAuthenticate measure wire sends; committedAuthenticated measures first auth-confirmed React commit. No token values retained. Layout effects measure committed rows, not physical paint. p99 at n=30 is maximum.',
		'Unused collections are only declared: no size/toArray/preload/state probes. Add/Remove counts are captured before cleanup and asserted to exclude unused query paths. Correctness-mode measurements are diagnostic only; use a quiet window for timing claims.',
	]}
	mkdirSync(dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2)+'\n')
	console.log(JSON.stringify({output,summary,comparisonToHooks,startupBudget,failures},null,2))
	if(failures.length&&!allowUnused) process.exitCode=1
} finally { await browser.close() }
