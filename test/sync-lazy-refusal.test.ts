// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

for (const sdk of ['simple', 'react'] as const)
	for (const scenario of [
		'pending-markers',
		'adopted-pages',
		'adopted-split',
		'loaded-marker',
		'pending-loaded-marker',
		'recovery-replay',
		'recovery-late',
	] as const) {
		test(`${sdk}: lazy refusal survives ${scenario}`, () => {
			const directory = mkdtempSync(resolve(tmpdir(), 'sync-lazy-display-'))
			try {
				// Hold the real engine continuation without exposing a production loader hook.
				const source = readFileSync(resolve('src/sync/lazy.ts'), 'utf8')
					.replace(
						"loading = import('./collection')",
						"loading = globalThis.engineGate.then(() => import('./collection'))",
					)
					.replace(
						/(['"])(\.{1,2}\/[^'"]+)\1/g,
						(_match, quote, name) => quote + resolve('src/sync', name) + quote,
					)
					.replace(
						/from '(@tanstack\/db|convex\/server|convex\/values)'/g,
						(_match, name) => `from '${import.meta.resolve(name)}'`,
					)
				writeFileSync(resolve(directory, 'lazy.ts'), source)
				writeFileSync(
					resolve(directory, 'probe.ts'),
					`
import assert from 'node:assert/strict'
import { createKit } from './lazy.ts'
import { memoryAdapter } from ${JSON.stringify(resolve('src/sync/persistence.ts'))}
import { nativeClient } from ${JSON.stringify(resolve('test/fixture-sync/native-client.ts'))}
import { makeFunctionReference } from ${JSON.stringify(import.meta.resolve('convex/server'))}
import { createMemoryInvalidationChannel } from ${JSON.stringify(resolve('src/sync/channel.ts'))}
import { recheckClient } from ${JSON.stringify(resolve('src/sync/client.ts'))}
import { refusalIdentity } from ${JSON.stringify(resolve('src/sync/refusal.ts'))}
await import(${JSON.stringify(resolve('src/sync/collection.ts'))})
const tick = () => new Promise(resolve => setTimeout(resolve, 20))
let load
globalThis.engineGate = new Promise(resolve => { load = resolve })
const net = nativeClient(${JSON.stringify(sdk)})
const scenario = ${JSON.stringify(scenario)}
const storage = memoryAdapter(), channel = createMemoryInvalidationChannel()
let releaseMarkers
const markerGate = new Promise(resolve => { releaseMarkers = resolve })
const adapter = (scenario === 'pending-markers' || scenario === 'pending-loaded-marker')
 ? {...storage, async pending(scope) { const markers = await storage.pending(scope); await markerGate; return markers }}
 : storage
if (scenario === 'loaded-marker' || scenario === 'pending-loaded-marker' || scenario.startsWith('recovery-')) await storage.mark('A', refusalIdentity('A','rows:page',{}))
const kit = createKit({ client:net.client, adapter, channel, scope:'A', auth:false })
const query = makeFunctionReference('rows:page')
const rows = kit.collection({ id:'rows', query, pageSize:2 })
const observer = rows.subscribeChanges(() => {})
net.open()
const first = net.adds()[0].queryId
if (scenario.startsWith('recovery-')) {
 await tick()
 assert.equal(rows.utils.getState().status,'error')
 const identity = refusalIdentity('A','rows:page',{})
 const recover = origin => channel.publish({scope:'A',origin,kind:'recover',identity})
 recover('peer-1');await tick()
 assert.equal(net.client.connectionState().isWebSocketConnected,false)
 await net.reconnect()
 if (scenario === 'recovery-replay') for (let i=0;i<3;i++) { recover('peer-'+(i+2)); await tick() }
 assert.equal(net.client.connectionState().isWebSocketConnected,true,'duplicates while awaiting own answer do not restart')
 assert.deepEqual(rows.toArray,[])
 assert.ok((await storage.pending('A')).includes(identity),'durable fence remains')
 net.transition(net.adds()[0].queryId,'success',{page:[{_id:'fresh'}],continueCursor:'',isDone:true})
 await tick()
 assert.equal(rows.utils.getState().status,'live')
 for(let i=0;i<3;i++) { recover('late-peer-'+i); await tick() }
 assert.equal(net.client.connectionState().isWebSocketConnected,true,'late recovery cannot restart a live shell')
 assert.equal(net.connections(),2,'all peers share one restart for this refusal')
 assert.deepEqual(rows.toArray.map(row=>row._id),['fresh'])
 net.transition(net.adds()[0].queryId,'failure');await tick()
 recover('new-refusal');await tick()
 assert.equal(net.client.connectionState().isWebSocketConnected,false,'genuinely new refusal permits another request')
 await net.reconnect();net.transition(net.adds()[0].queryId,'success',{page:[{_id:'new-refusal-answer'}],continueCursor:'',isDone:true});await tick()
 load();await tick();observer.unsubscribe();await kit.close();await net.client.close()
 console.log('passed');process.exit(0)
}
if (scenario === 'loaded-marker' || scenario === 'pending-loaded-marker') {
 const pending = scenario === 'pending-loaded-marker' ? rows.utils.awaitSync().then(()=> 'resolved',e=>e.code) : undefined
 releaseMarkers()
 await tick()
 assert.equal(rows.utils.getState().status,'error','loaded marker reports error before engine loads')
 assert.equal(rows.utils.getState().error.code,'QUERY_REFUSED')
 const outcome = await Promise.race([pending ?? rows.utils.awaitSync().then(()=> 'resolved',e=>e.code),tick().then(()=> 'pending')])
 assert.equal(outcome,'QUERY_REFUSED','awaitSync rejects before engine loads')
 load();await tick();observer.unsubscribe();await kit.close();await net.client.close()
 console.log('passed');process.exit(0)
}
const value = {page:[{_id:'private'}],continueCursor:'next',isDone:false}
net.transition(first, 'success', value)
await tick()
const identity = refusalIdentity('A','rows:page',{})
if (scenario === 'adopted-split') {
 net.transition(first, 'success', {...value, page:[], splitCursor:'middle',pageStatus:'SplitRequired'})
 await tick()
 const children = net.adds().slice(-2)
 assert.equal(children.length,2)
 net.transition(children[0].queryId,'success',{page:[{_id:'left'}],continueCursor:'middle',isDone:false})
 await tick()
 load()
 for(let i=0;i<10;i++) await tick()
 for(const [i,child] of children.entries()) net.transition(child.queryId,'success',{page:[{_id:i?'right':'left'}],continueCursor:i?'next':'middle',isDone:i===1})
 for(let i=0;i<10;i++) await tick()
 assert.deepEqual(rows.toArray.map(row=>row._id),['left','right'],'pending split resumes after adoption')
 observer.unsubscribe();await kit.close();await net.client.close()
 console.log('passed')
 process.exit(0)
}
if (scenario === 'adopted-pages') {
 assert.deepEqual(rows.toArray.map(row => row._id), ['private'])
 const shell = rows.config.sync
 load()
 for(let i=0;i<15 && rows.config.sync === shell;i++) await tick()
 assert.notEqual(rows.config.sync, shell)
 await rows.utils.awaitSync()
 assert.deepEqual(rows.toArray.map(row => row._id), ['private'])
}
channel.publish({scope:'A',origin:'peer',kind:'invalidate',identity})
assert.deepEqual(rows.toArray, [])
releaseMarkers()
for(let i=0;i<5;i++) { recheckClient(net.client); await tick() }
assert.deepEqual(rows.toArray, [], 'cached replay after refusal cannot publish')
assert.deepEqual(await storage.entries('A'), [])
net.transition(first, 'success', value)
for(let i=0;i<10 && !rows.toArray.length;i++) await tick()
assert.deepEqual(rows.toArray.map(row=>row._id), ['private'], 'fresh equal-data answer recovers')
load()
for(let i=0;i<10;i++) await tick()
await rows.utils.awaitSync()
observer.unsubscribe();await kit.close();await net.client.close()
console.log('passed')
`,
				)
				const output = execFileSync('bun', ['--no-env-file', resolve(directory, 'probe.ts')], {
					encoding: 'utf8',
					timeout: 15000,
				})
				expect(output.trim()).toBe('passed')
			} finally {
				rmSync(directory, { recursive: true, force: true })
			}
		})
	}
