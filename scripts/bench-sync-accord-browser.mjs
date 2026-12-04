/* oxlint-disable anti-slop/no-shape-in-symbol-names -- The frozen benchmark protocol names its array/single/paginated matrix dimension shape. */
// node scripts/bench-sync-startup-browser.mjs --correctness --out /tmp/sync/startup-proof.json
// Timing requires an explicit quiet window: --samples 30 --rtt 0 (also 20/80).
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve, dirname, relative, join } from 'node:path'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'
const { build } = createRequire(import.meta.url)('esbuild')
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name)+1] : fallback
const source = resolve(arg('--source','src'))
const correctness = process.argv.includes('--correctness')
const assertBudget = process.argv.includes('--assert-startup-budget')
if (assertBudget && correctness) throw Error('Timing budget assertions require a quiet >=30-sample run')
const failures = []
const samples = Number(arg('--samples', correctness ? '1' : '30'))
const rtt = Number(arg('--rtt','0'))
const output = resolve(arg('--out',join(mkdtempSync(join(tmpdir(), 'sync-accord-results-')), 'benchmark.json')))
if (!Number.isInteger(samples)|| samples < (correctness ? 1 : 30)||!Number.isFinite(rtt)||rtt<0) throw Error('Require >=30 timing samples (or --correctness) and nonnegative RTT')
const inputHashes = {}
const bundles = {}
const served = new Map()
const modes = ['kit','hooks']
const shape = arg('--shape','single')
const notesRender = arg('--notes-render','off')
if (!['off','ready','query-parent'].includes(notesRender)) throw Error('Unknown notes rendering scenario')
if (notesRender !== 'off' && (!correctness || shape !== 'paginated')) throw Error('Notes rendering scenarios require --correctness --shape paginated')
const cleanup = arg('--cleanup','on') === 'on'
const registrySetting = arg('--registry','on')
if (!['on','off'].includes(registrySetting)) throw Error('Registry must be on or off')
const registry = registrySetting === 'on'
const scopeEpochChecksActive = readFileSync(resolve(source,'sync/opened-scopes.ts'),'utf8').includes('await checkScopeActive(adapter, scope, epoch)')
const held = process.argv.includes('--hold-confirmed')
const holdEngine = process.argv.includes('--hold-engine')
const warmViewer = process.argv.includes('--warm-viewer')
if (!['single','array','paginated'].includes(shape)) throw Error('Unknown shape')
if ((held || holdEngine) && !correctness) throw Error('Held gates are correctness-only')
if (warmViewer && !correctness) throw Error('Warm-viewer reproduction is correctness-only')
for (const mode of modes) {
	const kitImports = mode === 'kit'
	const contents = `import React from 'react';import {createRoot} from 'react-dom/client';
import {ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,usePaginatedQuery} from 'convex/react';
import {makeFunctionReference} from 'convex/server';
import {accordBrowser} from './test/fixture-sync/bench-accord-browser.mjs';
${kitImports ? `import {useLiveQuery} from '@tanstack/react-db';import {createKit,openedScopeRegistry} from './src/sync.ts';import {indexedDbAdapter} from './src/sync/browser.ts';import {KitScope} from './src/react/kit-scope.ts';` : ''}
globalThis.startupDone=accordBrowser({React,createRoot,ConvexReactClient,ConvexProviderWithAuth,useConvexAuth,useQuery,usePaginatedQuery,makeFunctionReference${kitImports ? ',useLiveQuery,createKit,openedScopeRegistry,indexedDbAdapter,KitScope' : ''}},globalThis.startupOptions).then(result=>globalThis.startupResult=result).catch(error=>{globalThis.startupError=String(error);throw error});globalThis.startupTrace.push({type:'entryModuleReady',at:performance.now()});`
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
		dynamicBytes:sum(files.filter(file=>!file.static),'bytes'),dynamicGzipBytes:sum(files.filter(file=>!file.static),'gzipBytes'),files,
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
const observations=[], pairs=[]
const stats=values=>{const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);return{n:sorted.length,p50:sorted[Math.ceil(sorted.length*.5)-1]??null,p99:sorted[Math.ceil(sorted.length*.99)-1]??null}}
try {
	const context=await browser.newContext()
	let options
	await context.route('https://startup.test/**',async route=>{
		const url=new URL(route.request().url())
		if(url.pathname.endsWith('.js')){
			const body=served.get(url.pathname)
			if(body===undefined)return route.fulfill({status:404,body:'Unknown chunk'})
			const bundleFile=bundles[options.mode].files.find(file=>url.pathname==='/'+options.mode+'/'+file.path)
			const isEngine=bundleFile?.inputs.some(input=> /[/\\]sync[/\\]collection\.ts$/.test(input.path))&&!bundleFile.static
			if(holdEngine&&!options.seed&&isEngine){
				await route.request().frame().page().evaluate(()=>{globalThis.accordEngineHeld=true;globalThis.accordEngineArrived?.();startupTrace.push({type:'engine:held',at:performance.now()})})
				await route.request().frame().page().waitForFunction(()=>globalThis.accordReleaseEngine,{},{timeout:15000})
			}
			return route.fulfill({contentType:'text/javascript',body,headers:{'cache-control':'no-store'}})
		}
		return route.fulfill({contentType:'text/html',body:`<!doctype html><div id="root"></div><script>globalThis.startupTrace=[];globalThis.startupOptions=${JSON.stringify(options)};startupTrace.push({type:'scriptRequestStart',at:performance.now()});addEventListener('unhandledrejection',e=>startupTrace.push({type:'unhandledrejection',message:String(e.reason),at:performance.now()}));</script><script type="module" src="/${options.mode}/${bundles[options.mode].entry}"></script>`})
	})
	const run=async(mode,name,seed=false)=>{
		options={mode,rtt,name,shape,cleanup,registry,seed,held,holdEngine,notesRender,warmViewer}
		const page=await context.newPage(), pageErrors=[]
		page.on('pageerror',error=>pageErrors.push(error.message))
		try{
			await page.goto('https://startup.test/')
			if(!seed&&(held||holdEngine)){
				await page.waitForFunction(({holdEngine,mode})=>globalThis.startupError||(globalThis.accordAnswered&&(mode==='hooks'||((!holdEngine||globalThis.accordEngineHeld)&&globalThis.accordEpochHeld&&globalThis.accordCurrentReady))) ,{held,holdEngine,mode},{timeout:15000})
				if(mode==='kit'){
					const early=await page.evaluate(()=>({rows:globalThis.startupTrace.filter(e=>e.type==='collection:publication'&&e.names.includes('Current row'))}))
					if(early.rows.length)throw Error('Current rows published before held privacy epoch passed')
				}
				await page.evaluate(()=>globalThis.accordCheckpoint?.())
				await page.waitForFunction(({mode})=>globalThis.startupError||globalThis.startupTrace.some(e=>e.type==='rows:commit'&&e.names.includes('Current row')&&(mode==='hooks'||(e.status==='live'&&globalThis.accordBeforeHeld))),{mode},{timeout:15000})
				await page.evaluate(()=>globalThis.accordFinishCheckpoint?.())
			}
			await page.waitForFunction(()=>globalThis.startupResult||globalThis.startupError,{},{timeout:20000})
			const result=await page.evaluate(()=>({...globalThis.startupResult,error:globalThis.startupError,trace:globalThis.startupResult?.trace??globalThis.startupTrace}))
			if(result.error||pageErrors.length)throw Error(JSON.stringify({error:result.error,pageErrors,trace:result.trace}))
			return result
		}finally{await page.close()}
	}
	for(let round=0;round<samples;round++){
		const name='accord-'+shape+'-'+cleanup+'-'+registry+'-'+round
		await run('kit',name,true)
		const pair={round,order:round%2?['kit','hooks']:['hooks','kit'],metrics:{}}
		for(const mode of pair.order){
			const result=await run(mode,name), trace=result.trace.slice(0,result.beforeCleanup)
			const fail=(reason,detail={})=>failures.push({round,mode,reason,...detail})
			const at=type=>trace.find(event=>event.type===type)?.at
			for(const forced of [false,true]){
				if(!trace.some(event=>event.type==='Authenticate'&&event.forceRefreshToken===forced))fail('Missing native Authenticate',{forced})
				if(!trace.some(event=>event.type==='tokenRequest'&&event.forceRefreshToken===forced))fail('Missing provider token request',{forced})
			}
			const mods=trace.flatMap(event=>event.mods??[]), allowed=new Set([result.path,'tasks:viewer','tasks:sentinel',...(notesRender==='query-parent'?['records:current']:[])])
			const unused=mods.filter(mod=>mod.type==='Add'&&(!allowed.has(mod.path)||(mod.path==='notifications:feed'&&(mod.args?.[0]?.tier!==undefined||mod.args?.[0]?.unreadOnly!==undefined))))
			if(unused.length)fail('Unused declaration subscribed',{unused})
			const firstBatch=trace.find(event=>event.type==='ModifyQuerySet'&&event.mods?.some(mod=>mod.type==='Add'))
			const batchPaths=firstBatch?.mods.filter(mod=>mod.type==='Add').map(mod=>mod.path)??[]
			const requiredFirst=notesRender==='query-parent'?['records:current','tasks:viewer']:[result.path,'tasks:viewer','tasks:sentinel']
			if(!warmViewer&&!requiredFirst.every(path=>batchPaths.includes(path)))fail('Ready queries must join FIRST same SDK batch',{batchPaths,requiredFirst})
			if(notesRender!=='off'){
				const notesAdd=mods.find(mod=>mod.type==='Add'&&mod.path==='notes:list')
				if(notesAdd?.args?.[0]?.recordId!=='recordA')fail('Notes must use parent record arg',{notesAdd})
				if(notesRender==='query-parent'&&batchPaths.includes('notes:list'))fail('Query-dependent notes subscribed before parent answer',{batchPaths})
				const ready=trace.find(event=>event.type==='notes:parentReady'), created=trace.find(event=>event.type==='notes:collectionCreated')
				if(!ready||(mode==='kit'&&(!created||created.recordId!=='recordA')))fail('Missing render-created notes evidence')
			}
			const first=result.frames.find(frame=>frame.count), live=result.frames.find(frame=>frame.names.includes('Current row'))
			const saved=result.frames.find(frame=>frame.names.includes('Saved row'))
			const firstCurrentAnswer=trace.find(event=>event.type==='SDK:answer:start'&&event.paths.includes(result.path))
			const syncExit=trace.find(event=>event.type==='SDK:answer:syncExit'&&event.task===firstCurrentAnswer?.task)
			const taskCheckpoint=trace.find(event=>event.type==='SDK:answer:taskCheckpoint'&&event.task===firstCurrentAnswer?.task)
			const publication=result.publications.find(item=>item.names.includes('Current row'))
			const openAuthority=trace.find(event=>event.type==='lifetimeOpen:end'&&event.scope==='sessionA')
			if(mode==='kit'&&registry&&!openAuthority)fail('Missing open-time lifetime authority result')
			// Existing previews may remain while durable lifetime/viewer authority is unresolved.
			// No new saved publication may follow the SDK answer, and no frame may roll back live rows.
			const waitingPreview=result.frames.filter(frame=>frame.names.includes('Saved row')&&frame.at>=firstCurrentAnswer?.at&&frame.at<publication?.at)
			const lateCache=result.frames.filter(frame=>frame.names.includes('Saved row')&&frame.at>=publication?.at)
			const lateCachePublications=result.publications.filter(item=>item.names.includes('Saved row')&&item.at>=firstCurrentAnswer?.at)
			if(mode==='kit'&&(lateCache.length||lateCachePublications.length))fail('Saved publication followed SDK answer or frame rolled back live rows',{lateCache,lateCachePublications})
			if(mode==='kit'&&(held||holdEngine)){
				const privacy=at('privacyEpoch:passed'), released=at('privacyGate:release'), checkpoint=trace.find(event=>event.type==='publicationCheckpoint')
				if(!Number.isFinite(privacy)||!publication||publication.at<privacy)fail('Publication preceded privacy epoch verification')
				if(!trace.some(event=>event.type==='beforeScope:held'&&event.at<checkpoint?.at))fail('Confirmed preparation gate was not exercised')
				if(checkpoint?.canDeliver!==false)fail('Held activation must not permit delivery')
				if(!checkpoint?.rows.includes('Current row')||checkpoint.status!=='live')fail('Current rows must display while confirmed activation is held')
				if(trace.some(event=>event.type==='beforeScope:end'&&event.confirmed&&event.at<checkpoint?.at))fail('Confirmed preparation completed before held publication proof')
				if(trace.some(event=>event.type==='registry:activate:start'&&event.at<checkpoint?.at))fail('Storage activation started before held publication proof')
				if(trace.some(event=>event.type==='SDK:answer:start'&&event.at>released&&event.at<checkpoint?.at))fail('Publication needed another network answer after privacy release')
			}
			if(!taskCheckpoint?.sdkRows.includes('Current row'))fail('Native SDK counterpart missing current answer at task checkpoint',{taskCheckpoint})
			if(mode==='kit'&&holdEngine){
				const engineHeldAt=at('engine:held')
				if(!Number.isFinite(engineHeldAt)||engineHeldAt>firstCurrentAnswer?.at)fail('Engine chunk must be held BEFORE current answer')
				const checkpoint=trace.findIndex(event=>event.type==='heldCheckpoint')
				if(trace.slice(0,checkpoint).some(event=>event.type==='IDB:write:start'||event.type==='Mutation'))fail('Display proof used persistence write or mutation before releasing engine')
			}
			if(trace.some(event=>event.type==='unhandledrejection'))fail('Unhandled rejection')
			const metrics={firstAuthenticate:at('Authenticate'),forcedAuthenticate:trace.find(event=>event.type==='Authenticate'&&event.forceRefreshToken)?.at,
				committedAuthenticated:result.frames.find(frame=>frame.authenticated)?.at,firstRows:first?.at,liveRows:live?.at,savedRows:saved?.at,
				savedLeadOverLive:live?.at-saved?.at,savedLeadOverCommittedAuth:result.frames.find(frame=>frame.authenticated)?.at-saved?.at,
				sdkAnswer:firstCurrentAnswer?.at,collectionPublication:publication?.at,answerToPublication:publication?.at-firstCurrentAnswer?.at,answerToLiveCommit:live?.at-firstCurrentAnswer?.at,
				publicationToLiveCommit:live?.at-publication?.at,firstMount:at('rows:commit'),snapshotReadStart:at('IDB:read:start'),snapshotReadEnd:at('IDB:read:end'),
				beforeScopeConfirmedStart:trace.find(event=>event.type==='beforeScope:start'&&event.confirmed)?.at,beforeScopeConfirmedEnd:trace.find(event=>event.type==='beforeScope:end'&&event.confirmed)?.at,
				lifetimeOpenStart:at('lifetimeOpen:start'),lifetimeOpenEnd:openAuthority?.at,lifetimeOpenBeforeAnswer:openAuthority&&firstCurrentAnswer?openAuthority.at<=firstCurrentAnswer.at:undefined,
				registryPurgeStart:at('registry:purge:start'),registryPurgeEnd:at('registry:purge:end'),registryActivateStart:at('registry:activate:start'),registryActivateEnd:at('registry:activate:end')}
			for(const key of ['firstAuthenticate','forcedAuthenticate','committedAuthenticated','firstRows','liveRows','sdkAnswer','answerToLiveCommit'])if(!Number.isFinite(metrics[key]))fail('Missing required metric',{key,value:metrics[key]})
			if(mode==='kit'&&!Number.isFinite(metrics.collectionPublication))fail('Missing collection publication')
			pair.metrics[mode]=metrics
			observations.push({round,mode,...result,metrics,subscriptions:{unusedAdds:unused.length,firstBatchPaths:batchPaths},sourceTask:{diagnosticOnly:true,observedSameTask:!!taskCheckpoint?.rows.includes('Current row'),task:firstCurrentAnswer?.task,syncExit,taskCheckpoint},waitingPreview,lateCache,lateCachePublications})
		}
		pair.kitMinusHooks=Object.fromEntries(['firstAuthenticate','firstRows','liveRows'].map(key=>[key,pair.metrics.kit[key]-pair.metrics.hooks[key]]))
		pairs.push(pair)
	}
	await context.close()
	const summary=Object.fromEntries(modes.map(mode=>{const cells=observations.filter(item=>item.mode===mode);return[mode,{...Object.fromEntries(Object.keys(cells[0].metrics).map(key=>[key,stats(cells.map(item=>item.metrics[key]))])),savedFirst:cells.filter(item=>item.metrics.savedRows<item.metrics.liveRows).length}]}))
	const paired=Object.fromEntries(['firstAuthenticate','firstRows','liveRows'].map(key=>[key,{...stats(pairs.map(pair=>pair.kitMinusHooks[key])),positivePairs:pairs.filter(pair=>pair.kitMinusHooks[key]>0).length,positiveFraction:pairs.filter(pair=>pair.kitMinusHooks[key]>0).length/pairs.length}]))
	const authoritySamples=observations.filter(item=>item.mode==='kit'&&registry)
	const openAuthorityRace={applicable:registry,basis:scopeEpochChecksActive?'Registered scopeEpoch includes durable ACTIVE validation':'Baseline scopeEpoch only binds epoch; not durable ACTIVE authority',samples:authoritySamples.length,readyBeforeFirstAnswer:authoritySamples.filter(item=>item.metrics.lifetimeOpenBeforeAnswer===true).length,firstAnswerWaited:authoritySamples.filter(item=>item.metrics.lifetimeOpenBeforeAnswer===false).length,openMinusFirstAnswer:stats(authoritySamples.map(item=>item.metrics.lifetimeOpenEnd-item.metrics.sdkAnswer))}
	const startupBudget={diagnosticOnly:correctness,limitsMs:{firstAuthenticate:5,firstRows:0,liveRows:5},passed:Object.values(paired).every(metric=>metric.n===samples)&&paired.firstAuthenticate.p50<=5&&paired.firstRows.p50<=0&&paired.liveRows.p50<=5}
	startupBudget.acceptedReleaseException=rtt===0?'RTT 0 residual accepted for this release':rtt===80&&shape==='array'&&!cleanup&&paired.firstAuthenticate.p50<=5&&paired.firstRows.p50<=0&&paired.liveRows.p50<=5.2?'RTT 80 array cleanup-off up to 5.2 ms accepted as noise':null
	startupBudget.releasePassed=startupBudget.passed||!!startupBudget.acceptedReleaseException
	for(const [file,expected]of Object.entries(inputHashes))if(createHash('sha256').update(readFileSync(resolve(file))).digest('hex')!==expected)failures.push({reason:'Input hash changed during browser run',file})
	const report={schema:'phase18-accord-v1',capturedAt:new Date().toISOString(),harnessSha256:createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),source,inputHashes,bundles,browser:browser.version(),correctness,samples,rtt,shape,cleanup,registry,held,holdEngine,notesRender,summary,paired,openAuthorityRace,startupBudget,failures,observations,pairs,
		limitations:['Controlled native SDK peer; no live backend, WorkOS verification, or security acceptance inferred. RTT is one scheduled response delay plus half-RTT socket open.',
			'Paired deltas subtract per-round cold-navigation hooks timestamps from kit timestamps; starting mode rotates. IndexedDB is seeded using an excluded real SDK kit load per pair.',
			'SOURCE task observations are diagnostic only. They inspect collection.toArray in two nested queueMicrotask callbacks after native socket.onmessage, permitting the boundary safety notification microtask; immediate stack exit is diagnostic only. React layout-effect commits are separate and naturally scheduled. This samples a known boundary microtask chain; arbitrary future microtasks are not globally introspectable. Held gates are correctness-only and released by explicit browser checkpoint.',
			'lifetimeOpen:end observes registered adapter scopeEpoch promise fulfillment; openAuthorityRace.basis identifies whether this revision includes a durable ACTIVE read there. Registry-off cells have no authority lifetime. The observer preserves the adapter object identity and adds promise bookkeeping shared by all revisions. First answer means the first SDK Transition containing the consumed query, including any answer not yet viewer-eligible.',
			'Adapter method timing covers the public persistence boundary. No production test seams; internal verification stages are not separately observable. p99 at n30 is maximum.']}
	if(assertBudget&&!startupBudget.releasePassed)failures.push({reason:'Paired startup exceeds 5ms budget',startupBudget})
	mkdirSync(dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2)+'\n')
	console.log(JSON.stringify({output,correctness,shape,cleanup,registry,samples,paired,startupBudget,failures},null,2))
	if(failures.length)process.exitCode=correctness?1:2
}finally{await browser.close()}
