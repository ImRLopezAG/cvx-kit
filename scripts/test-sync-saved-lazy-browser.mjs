/* oxlint-disable anti-slop/no-shape-in-symbol-names -- The frozen benchmark protocol names its array/single/paginated matrix dimension shape. */
// Correctness only: native Convex SDK, Chromium, real IDB and held production ESM chunk.
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync,mkdirSync,readdirSync, mkdtempSync } from 'node:fs'
import {resolve,relative,dirname,join} from 'node:path'
import {createRequire} from 'node:module'
import {chromium} from '@playwright/test'
const {build}=createRequire(import.meta.url)('esbuild')
const arg=(key,fallback)=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:fallback
const source=resolve(arg('--source','src'))
const output=resolve(arg('--out',join(mkdtempSync(join(tmpdir(), 'sync-saved-lazy-results-')), 'proof.json')))
const shapes=arg('--shape','all')==='all'?['array','single','paginated']:[arg('--shape')]
const scenarios=arg('--scenario','all')==='all'?['saved-first','live-first','live-empty','handoff','anonymous','scope-switch']:[arg('--scenario')]
assert(shapes.every(value=>['array','single','paginated'].includes(value)),'Unknown shape')
assert(scenarios.every(value=>['saved-first','live-first','live-empty','handoff','anonymous','scope-switch'].includes(value)),'Unknown scenario')
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex')
function hashes(dir){return Object.fromEntries(readdirSync(dir,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>{const path=join(entry.parentPath??entry.path,entry.name);return [relative(source,path),hash(path)]}).sort(([a],[b])=>a.localeCompare(b)))}
const harnessHashes=()=>Object.fromEntries(['scripts/test-sync-saved-lazy-browser.mjs','test/fixture-sync/saved-lazy-browser.mjs'].map(path=>[path,hash(path)]))
const report={workspaceHead:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),sourceRevision:arg('--source-revision',null),source,startedAt:new Date().toISOString(),sourceBefore:hashes(source),harnessHashes:harnessHashes(),cases:[],failures:[],limitations:[
	'Controlled native protocol peer; no deployed backend or JWT cryptographic validation. Security is not inferred from ordering.',
	'Correctness watchdogs bound gate observations, not performance budgets. Missing read/display checkpoints remain RED.',
	'Controller uniqueness is inferred from observable reads and native subscription ownership, not a production identity seam.',
	'Scope-switch covers supported scope A to B invalidation; token rotation uses the real SDK forced Authenticate. No invented reactive argument API.',
	'Hydration is observed through public collection.config.sync identity replacement, verified against the pinned engine reuse assignment. Revalidate this implementation-coupled observable for future candidates.',
	'Anonymous covers the SDK null-token fallback and KitScope null-scope admission gate, not eligible viewer-cache restoration. Require completed engine null-scope lifecycle and a fresh consumed-query SDK answer/checkpoint/callback.',
]}
let browser
const save=()=>{report.sourceAfter=hashes(source);report.sourceStable=JSON.stringify(report.sourceBefore)===JSON.stringify(report.sourceAfter);report.harnessAfter=harnessHashes();report.harnessStable=JSON.stringify(report.harnessHashes)===JSON.stringify(report.harnessAfter);mkdirSync(dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2)+'\n')}
try{
	const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';
import {ConvexReactClient,ConvexProviderWithAuth,useQuery,useConvexAuth} from 'convex/react';
import {makeFunctionReference,getFunctionName} from 'convex/server';import {useLiveQuery} from '@tanstack/react-db';
import {createKit,openedScopeRegistry} from './src/sync.ts';import {indexedDbAdapter} from './src/sync/browser.ts';import {KitScope} from './src/react/kit-scope.ts';
import {savedLazyBrowser} from './test/fixture-sync/saved-lazy-browser.mjs';
savedLazyBrowser({React,createRoot,ConvexReactClient,ConvexProviderWithAuth,useQuery,useConvexAuth,makeFunctionReference,getFunctionName,useLiveQuery,createKit,openedScopeRegistry,indexedDbAdapter,KitScope},globalThis.savedOptions);`,resolveDir:process.cwd()},
		plugins:[{name:'source',setup(b){b.onResolve({filter:/^\.\/src\//},args=>({path:resolve(source,args.path.slice(6))}))}}],
		nodePaths:[resolve('node_modules')],bundle:true,splitting:true,minify:true,write:false,metafile:true,platform:'browser',format:'esm',outdir:'/tmp/sync/saved-lazy-esm',define:{'process.env.NODE_ENV':'"production"'}})
	const outputs=Object.fromEntries(Object.entries(bundle.metafile.outputs).map(([path,meta])=>[resolve(path),meta]))
	const entry=Object.keys(outputs).find(path=>outputs[path].entryPoint==='<stdin>')
	const engine=Object.keys(outputs).find(path=>outputs[path].entryPoint?.endsWith('/sync/collection.ts'))
	const storage=Object.keys(outputs).find(path=>outputs[path].entryPoint?.endsWith('/sync/browser-engine.ts'))
	assert(entry&&engine&&storage,'Missing real entry/collection/storage dynamic output')
	const initial=new Set(),walk=path=>{if(initial.has(path))return;initial.add(path);for(const edge of outputs[path].imports)if(!edge.external&&edge.kind!=='dynamic-import')walk(resolve(edge.path))}
	walk(entry);assert(!initial.has(engine),'Collection engine is statically imported')
	const routePath=path=>'/'+relative(dirname(entry),path)
	const files=new Map(bundle.outputFiles.map(file=>[routePath(file.path),file.text]))
	report.graph={entry:routePath(entry),engine:routePath(engine),storage:routePath(storage),outputs,staticOutputs:[...initial]}
	browser=await chromium.launch({headless:true});report.browser=browser.version()
	for(const shape of shapes)for(const scenario of scenarios){
		const cell={shape,scenario,failures:[],checkpoints:[],seed:null,probe:null,exitCode:0}
		report.cases.push(cell)
		cell.sourceBefore=hashes(source);cell.harnessBefore=harnessHashes()
		assert.deepEqual(cell.sourceBefore,report.sourceBefore,'Source drift before case');assert.deepEqual(cell.harnessBefore,report.harnessHashes,'Harness drift before case')
		const context=await browser.newContext()
		let options,releaseEngine,held=false,released=false
		const engineGate=new Promise(resolve=>{releaseEngine=resolve})
		await context.route('https://saved-lazy.test/**',async route=>{
			const path=new URL(route.request().url()).pathname
			if(files.has(path)){
				if(!options.seed&&path===routePath(engine)){held=true;await engineGate}
				return route.fulfill({contentType:'text/javascript',body:files.get(path),headers:{'cache-control':'no-store'}})
			}
			return route.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div><script>globalThis.savedOptions='+JSON.stringify(options)+'</script><script type="module" src="'+routePath(entry)+'"></script>'})
		})
		let probe
		const unexpected=[],name='saved-proof-'+shape+'-'+scenario+'-'+Date.now()
		const open=async seed=>{
			options={shape,scenario,name,seed};const page=await context.newPage();page.on('pageerror',error=>unexpected.push(error.message));await page.goto('https://saved-lazy.test/');await page.waitForFunction(()=>globalThis.savedProof,{},{timeout:10000});return page
		}
		const facts=page=>page.evaluate(()=>({trace:savedProof.trace,frames:savedProof.frames,errors:savedProof.errors,unhandled:savedProof.unhandled}))
		const expectedFail=(reason,detail)=>{cell.failures.push({reason,anticipated:true,detail});cell.exitCode=1}
		const wait=async(page,predicate,timeout=2000)=>{
			try{await page.waitForFunction(predicate,{},{timeout});return true}catch(error){if(error.name==='TimeoutError')return false;throw error}
		}
		const snap=async(page,label)=>{const value=await page.evaluate(label=>savedProof.checkpoint(label),label);cell.checkpoints.push(value);return value}
		try{
			const seed=await open(true)
			assert(await wait(seed,()=>savedProof.frames.some(frame=>frame.rows.includes('Saved row')&&frame.status==='live'),10000),'Seed did not reach real SDK live rows')
			cell.seed=await seed.evaluate(()=>savedProof.seedDone());cell.seedEvidence=await facts(seed)
			assert(cell.seedEvidence.trace.some(event=>event.type==='adapter:end'&&event.method==='write'),'Seed did not persist snapshot')
			await seed.evaluate(()=>savedProof.close());await seed.close()
			const page=await open(false);probe=page
			assert(await wait(page,()=>savedProof.trace.some(event=>event.type==='wire'&&event.message.type==='ModifyQuerySet'),10000),'No native query batch')
			if(scenario!=='anonymous')assert(await wait(page,()=>savedProof.trace.some(event=>event.type==='wire'&&event.message.type==='Authenticate'&&event.forced===true),10000),'No forced native Authenticate')
			assert(held,'Actual collection chunk was not held')
			cell.savedReadEligibility={eligible:scenario!=='anonymous',reason:scenario==='anonymous'?'KitScope clears the unauthenticated viewer scope; its saved cache is ineligible':null}
			if(cell.savedReadEligibility.eligible){
				const readAvailable=await wait(page,()=>savedProof.trace.some(event=>event.type==='read:physical'))
				if(!readAvailable)expectedFail('No pre-engine saved read',{engineHeld:held})
				else assert((await facts(page)).trace.some(event=>event.type==='read:physical'&&event.present),'Seeded snapshot was absent from real storage')
			}
			if(scenario==='saved-first'){
				const displayed=await wait(page,()=>savedProof.frames.some(frame=>frame.rows.includes('Saved row')&&frame.status==='historical'))
				const before=await snap(page,'saved-before-answer-and-engine')
				if(!displayed||!before.rows.includes('Saved row')||before.status!=='historical')expectedFail('Saved source/dependent not historical before engine',before)
			}else if(scenario==='scope-switch'){
				await page.evaluate(()=>savedProof.answer('Old scope row'))
				await snap(page,'scope-A-old-watch-answer-and-read-held');await page.evaluate(()=>savedProof.switchScope())
				await snap(page,'scope-B-before-old-read-release');await page.evaluate(()=>savedProof.releaseRead())
				const after=await snap(page,'scope-B-after-old-read-release')
				assert(!after.rows.includes('Saved row'),'Old scope A read published into B')
				assert(!after.rows.includes('Old scope row'),'Old scope A native answer published into B')
			}else if(scenario==='anonymous'){
				await page.evaluate(()=>savedProof.answer());await page.evaluate(()=>savedProof.releaseRead());const before=await snap(page,'anonymous-answer-read-release')
				const anonymous=await facts(page)
				assert(anonymous.trace.some(event=>event.type==='SDK:answer'&&event.includeConsumed&&event.identity===0&&event.queries.some(query=>query.path!== 'tasks:viewer')),'Missing actual anonymous identity0 consumed-query answer')
				assert(!anonymous.trace.some(event=>event.type==='wire'&&event.message.type==='Authenticate'&&event.message.tokenType==='User'),'Anonymous probe sent a User token')
				assert(!before.rows.includes('Current row')&&before.status!=='live','Anonymous native answer admitted as live')
			}else{
				await page.evaluate(()=>savedProof.answer())
				const live=await wait(page,()=>{const value=savedProof.peek(),expected=savedOptions.scenario==='live-empty'?[]:['Current row'];return value.status==='live'&&value.frame?.status==='live'&&JSON.stringify(value.rows)===JSON.stringify(expected)&&JSON.stringify(value.frame.rows)===JSON.stringify(expected)})
				const before=await snap(page,'current-answer-before-saved-release')
				if(!live)expectedFail('Current source/dependent not live before engine',before)
				if(scenario!=='handoff')await page.evaluate(()=>savedProof.releaseRead())
				const after=await snap(page,'late-saved-before-engine-release')
				assert(!after.rows.includes('Saved row'),'Late saved read overwrote current SDK rows')
			}
			const heldFacts=await facts(page);cell.beforeEngine=heldFacts
			assert(!heldFacts.trace.some(event=>event.type==='adapter:start'&&['write','mark','unmark'].includes(event.method)),'Pre-engine proof wrote snapshot or acknowledged a marker')
			await page.evaluate(()=>{globalThis.savedEngineReleased=true;savedProof.checkpoint('engine-route-release')});released=true;releaseEngine()
			if(scenario==='handoff'){
				assert(await wait(page,()=>savedProof.hydrated(),10000),'Actual engine hydration not observed before held read release')
				assert(await wait(page,()=>savedProof.trace.some(event=>event.type==='read:held'),10000),'No actual saved read was held at engine hydration')
				await snap(page,'actual-engine-hydrated-read-still-held')
				await page.evaluate(()=>savedProof.releaseRead())
			}
			else await page.evaluate(()=>savedProof.releaseRead())
			if(scenario!=='anonymous')await page.evaluate(scenario=>savedProof.answer(scenario==='scope-switch'?'Scope B row':'Current row'),scenario)
			if(scenario!=='anonymous')await page.evaluate(()=>savedProof.settle())
			else{
				assert(await wait(page,()=>savedProof.hydrated(),10000),'Anonymous engine hydration not observed')
				assert(await wait(page,()=>savedProof.trace.some(event=>event.type==='scope:complete'&&event.target===null&&event.engineHydrated&&event.engineReleased),10000),'Anonymous null-scope lifecycle did not complete after engine hydration')
				const marker=await page.evaluate(()=>savedProof.trace.length)
				const task=await page.evaluate(()=>savedProof.answer('Fresh anonymous row'))
				assert(Number.isInteger(task),'Fresh anonymous answer did not reach native socket')
				await page.waitForFunction(({marker,task})=>savedProof.trace.slice(marker).some(event=>event.type==='SDK:taskCheckpoint'&&event.task===task)&&savedProof.trace.slice(marker).some(event=>event.type==='watch:callback'&&event.path!=='tasks:viewer'&&event.task===task),{marker,task},{timeout:10000})
				const proof=await facts(page),fresh=proof.trace.slice(marker)
				assert(fresh.some(event=>event.type==='SDK:answer'&&event.task===task&&event.identity===0&&event.queries.some(query=>query.path!=='tasks:viewer')),'Missing fresh post-hydration identity0 consumed-query answer')
				cell.anonymousCheckpoint={marker,task,scopeCompletion:proof.trace.findLast(event=>event.type==='scope:complete'&&event.target===null&&event.engineHydrated),events:fresh}
				const anonymous=await snap(page,'anonymous-fresh-answer-after-completed-null-scope')
				assert.deepEqual(anonymous.rows,[],'Anonymous source rows escaped gate');assert.deepEqual(anonymous.frame?.rows,[],'Anonymous dependent rows escaped gate');assert.notEqual(anonymous.status,'live');assert.notEqual(anonymous.frame?.status,'live')
			}
			if(scenario!=='anonymous'){
				const exact=await wait(page,()=>{const value=savedProof.peek(),expected=savedOptions.scenario==='scope-switch'?['Scope B row']:savedOptions.scenario==='live-empty'?[]:['Current row'];return value.status==='live'&&value.frame?.status==='live'&&JSON.stringify(value.rows)===JSON.stringify(expected)&&JSON.stringify(value.frame.rows)===JSON.stringify(expected)})
				assert(exact,'Final source/dependent did not match exact current content')
			}
			await snap(page,'after-engine-and-read-release')
			if(shape==='paginated'&&['live-first','live-empty','handoff'].includes(scenario)){
				const before=await facts(page)
				await page.evaluate(()=>savedProof.loadMore())
				const after=await facts(page),extra=after.trace.slice(before.trace.length)
				const adds=extra.flatMap(event=>event.type==='wire'?(event.message.modifications??[]):[]).filter(mod=>mod.type==='Add'&&mod.udfPath==='notifications:feed')
				cell.cursorProof={hasMoreBefore:cell.checkpoints.at(-1).hasMore,adds}
				if(scenario==='live-empty')assert.equal(adds.length,0,'Empty done-page retained a saved cursor')
				else assert(adds.some(mod=>mod.args[0].paginationOpts.cursor==='current-next')&&adds.every(mod=>{const opts=mod.args[0].paginationOpts;return opts.cursor!=='saved-next'&&opts.endCursor!=='saved-next'&&(opts.cursor==='current-next'||(opts.cursor===null&&opts.endCursor==='current-next'))}),'loadMore adopted stale saved cursor')
			}
			cell.probe=await facts(page)
			assert.deepEqual(cell.probe.errors,[],'Kit/Scope error');assert.deepEqual(cell.probe.unhandled,[],'Unhandled rejection')
			const wire=cell.probe.trace.filter(event=>event.type==='wire')
			assert(!wire.some(event=>event.message.type==='Mutation'),'Proof unexpectedly sent mutation')
			assert(!cell.probe.trace.some(event=>event.type==='adapter:start'&&event.method==='mark'),'Proof unexpectedly wrote marker')
			cell.noopUnmarks=cell.probe.trace.filter(event=>event.type==='unmark:before')
			assert(cell.noopUnmarks.every(event=>event.engineReleased&&event.expectedGeneration===null&&!event.versions.some(marker=>marker.key===event.key)&&!event.pending.includes(event.key)),'Actual marker acknowledgement or unverified unmark')
			if(scenario==='scope-switch'){
				const switched=cell.probe.trace.findIndex(event=>event.type==='scope:switch')
				assert(!cell.probe.trace.slice(switched+1).some(event=>['publication','frame'].includes(event.type)&&event.rows.some(row=>['Saved row','Old scope row'].includes(row))),'Scope A source publication/React frame crossed scope B boundary')
			}
			if(scenario==='anonymous'){
				assert(!cell.probe.trace.some(event=>['publication','frame'].includes(event.type)&&(event.status==='live'||event.rows.some(row=>['Current row','Fresh anonymous row'].includes(row)))),'Anonymous content/status published through engine hydration')
				assert(!cell.probe.trace.some(event=>event.type==='adapter:start'&&event.method==='write'),'Anonymous probe wrote a snapshot')
			}
			const reads=cell.probe.trace.filter(event=>event.type==='read:physical')
			cell.ownership={reads:reads.length,subscribe:cell.probe.trace.filter(event=>event.type==='watch:subscribe').length,unsubscribe:cell.probe.trace.filter(event=>event.type==='watch:unsubscribe').length}
			if(scenario==='handoff'&&reads.length!==1)expectedFail('Held saved read did not retain exactly one owner',cell.ownership)
			if(['live-first','live-empty','handoff'].includes(scenario)){
				const start=cell.probe.trace.find(event=>event.type==='SDK:answer'&&event.includeConsumed)?.at
				assert(!cell.probe.trace.some(event=>['frame','publication'].includes(event.type)&&event.at>=start&&event.rows.includes('Saved row')),'Late saved read changed a live React frame/publication')
			}
			assert.deepEqual(unexpected,[],'Browser exception')
			await page.evaluate(()=>savedProof.close());await page.close()
		}catch(error){if(probe)cell.probe=await facts(probe).catch(capture=>({captureError:String(capture)}));cell.exitCode=1;cell.failures.push({reason:error.stack??String(error),anticipated:false});report.failures.push({shape,scenario,unexpected:true});throw error}
		finally{if(!released)releaseEngine();await context.close();cell.sourceAfter=hashes(source);cell.harnessAfter=harnessHashes();cell.sourceStable=JSON.stringify(cell.sourceBefore)===JSON.stringify(cell.sourceAfter);cell.harnessStable=JSON.stringify(cell.harnessBefore)===JSON.stringify(cell.harnessAfter);save();assert(report.sourceStable&&cell.sourceStable,'Source hash drift');assert(report.harnessStable&&cell.harnessStable,'Harness hash drift')}
		console.log(JSON.stringify({shape,scenario,exitCode:cell.exitCode,failures:cell.failures.map(failure=>failure.reason)}))
	}
}catch(error){report.failures.push({reason:error.stack??String(error)});process.exitCode=1}
finally{await browser?.close();save();if(!report.sourceStable||!report.harnessStable||report.cases.some(cell=>cell.exitCode)||report.failures.length)process.exitCode=1;console.log(JSON.stringify({output,cases:report.cases.length,sourceStable:report.sourceStable,harnessStable:report.harnessStable,exitCode:process.exitCode??0}))}
