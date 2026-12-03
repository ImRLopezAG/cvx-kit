// Equivalent public constructor reachability: current kitCollection against the published rc.6 createSync.
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
const output=resolve(process.argv[2]??mkdtempSync(join(tmpdir(), 'sync-load-results-'))),dir=mkdtempSync('/tmp/sync-load-bench-')
mkdirSync(output,{recursive:true})
try {
 writeFileSync(join(dir,'package.json'),JSON.stringify({private:true,type:'module',dependencies:{'cvx-kit':'2.0.0-rc.6','@tanstack/db':'1.0.0-rc.1.5','@tanstack/convex-db-collection':'1.0.0-rc.1.5',convex:'1.51.0'}}))
 execFileSync('bun',['install','--ignore-scripts'],{cwd:dir,stdio:'pipe'})
 const bytes={}
 for(const subject of ['rc6','current']) {
  const result=await build({stdin:{contents:subject==='current'?`export {kitCollection as constructor} from ${JSON.stringify(resolve('dist/sync.mjs'))}`:`export {createSync as constructor} from 'cvx-kit/sync'`,resolveDir:subject==='current'?process.cwd():dir},bundle:true,write:false,platform:'browser',format:'esm',minify:true,logLevel:'error'})
  const code=result.outputFiles[0].contents
  writeFileSync(join(dir,subject+'.mjs'),code)
  bytes[subject]={raw:code.length,gzip:gzipSync(code).length}
 }
 if(process.argv.includes('--prepare-only')) {console.log('Prepared both public constructor bundles',bytes)} else {
 writeFileSync(join(dir,'load.mjs'),'const start=performance.now();const m=await import(process.argv[2]);globalThis.keep=m;console.log(performance.now()-start)')
 const sample=s=>Number(execFileSync(process.execPath,['--no-warnings',join(dir,'load.mjs'),pathToFileURL(join(dir,s+'.mjs')).href],{encoding:'utf8'}))
 const state={uptime:execFileSync('uptime',{encoding:'utf8'}).trim(),power:execFileSync('sh',['-c','pmset -g | grep lowpowermode'],{encoding:'utf8'}).trim()}
 console.log('Timing state',state)
 for(let i=0;i<10;i++)for(const s of ['rc6','current'])sample(s)
 const samples={rc6:[],current:[]}
 for(let i=0;i<1000;i++)for(const s of i%2?['current','rc6']:['rc6','current'])samples[s].push(sample(s))
 const pct=(a,p)=>[...a].sort((a,b)=>a-b)[Math.ceil(a.length*p)-1]
 const summary=Object.fromEntries(Object.entries(samples).map(([s,a])=>[s,{n:a.length,p50:pct(a,.5),p99:pct(a,.99)}]))
 const comparisons={p50Ratio:summary.current.p50/summary.rc6.p50,p99Ratio:summary.current.p99/summary.rc6.p99,p50Difference:summary.current.p50-summary.rc6.p50,p99Difference:summary.current.p99-summary.rc6.p99,gzipRatio:bytes.current.gzip/bytes.rc6.gzip,gzipDifference:bytes.current.gzip-bytes.rc6.gzip}
 const report={state,method:'1000 rotated fresh Node process imports each, minified browser ESM bundles retaining the public constructor; gzip bytes; wall ms, not React render',bytes,summary,comparisons,samples}
 writeFileSync(join(output,'module-load.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({output,bytes,summary,comparisons}))
 }
} finally {rmSync(dir,{recursive:true,force:true})}
