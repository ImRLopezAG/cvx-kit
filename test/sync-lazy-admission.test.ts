// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

// One jitter seed: every scenario is deterministic per seed and the other seeds took the same paths.
for (const seed of [1])
	for (const sdk of ['simple', 'react'])
		for (const scenario of [
			'identity',
			'fresh-first',
			'fresh-replaced',
			'offline-replaced',
			'reconnect',
			'null-roundtrip',
			'close',
			'release',
		])
			test(`${sdk} seed${seed}: unloaded admission preserves ${scenario}`, () => {
				const directory = mkdtempSync(resolve(tmpdir(), 'sync-lazy-admission-'))
				try {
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
await import(${JSON.stringify(resolve('src/sync/collection.ts'))})
let jitter = ${seed}
const tick = async () => { jitter = (jitter * 1664525 + 1013904223) >>> 0; await new Promise(resolve => setImmediate(resolve)); for(let n=0;n<jitter%4;n++) await Promise.resolve() }
const wait = async (predicate) => { for(let i=0; i<1000; i++) { if(predicate()) return; await new Promise(r=>setTimeout(r,1)) } assert.fail('bounded observation expired') }
let load, release
 globalThis.engineGate = new Promise(resolve => { load = resolve })
const held = new Promise(resolve => { release = resolve })
const net = nativeClient(${JSON.stringify(sdk)}), adapter = memoryAdapter(), scenario = ${JSON.stringify(scenario)}
const kit = createKit({client:net.client, adapter, scope:'A', beforeScope:async(_, state)=>{if(state.confirmed) await held}})
const rows = kit.collection({ id:'rows', query:'lazyAdmission:rows', mutations:{write:{mutation:'lazyAdmission:write'}}})
void rows.preload().catch(()=>{})
const apply = async token => { net.client.setAuth(async()=>token,()=>{}); await tick() }
const confirm = () => net.transition(net.adds().at(-1).queryId,'success',[{_id:'one'}])
if (!scenario.startsWith('fresh') && scenario !== 'offline-replaced') {net.open(); await apply('A'); confirm(); await tick()}
let main='pending', stored='pending'
const reply = rows.mutations.write({name:'issued'})
void reply.then(()=>main='ok',e=>main=e.code)
void reply.stored.then(()=>stored='ok',e=>stored=e.code)
if(scenario.startsWith('fresh') || scenario === 'offline-replaced') {
 await apply('A')
 if(scenario === 'offline-replaced') await apply('B')
 net.open(); await tick(); confirm(); await tick()
 if(scenario === 'fresh-replaced') {await apply('B'); confirm(); await tick()}
} else if(scenario === 'identity') {await apply('B'); confirm(); await tick()}
else if(scenario === 'reconnect') {net.disconnect(); await net.reconnect(); await tick(); await apply('B'); confirm(); await tick()}
else if(scenario === 'null-roundtrip') {void kit.setScope(null).catch(()=>{}); void kit.setScope('A').catch(()=>{})}
else {void rows.utils[scenario]().catch(()=>{}); await wait(()=>stored !== 'pending'); assert.equal(stored,'KIT_SCOPE_UNAVAILABLE'); assert.equal(main,stored)}
assert.equal(net.mutations().length,0)
load(); release()
if(scenario === 'fresh-first') {
 await wait(()=>stored==='ok'); await wait(()=>net.mutations().length===1)
 net.resolveMutation(); confirm(); await reply
} else {
 await wait(()=>stored !== 'pending')
 assert.equal(stored, scenario==='null-roundtrip' ? 'SCOPE_RETIRED' : ['close','release'].includes(scenario) ? 'KIT_SCOPE_UNAVAILABLE' : 'VIEWER_UNCONFIRMED')
 assert.equal(main,stored)
 assert.equal(net.mutations().length,0)
 assert.equal(await adapter.outbox('A',state=>state.entries.length),0)
}
await kit.close().catch(()=>{}); await net.client.close()
console.log('PASS',scenario)
`,
					)
					expect(
						execFileSync('bun', ['--no-env-file', resolve(directory, 'probe.ts')], {
							encoding: 'utf8',
							timeout: 15000,
						}),
					).toContain('PASS')
				} finally {
					rmSync(directory, { recursive: true, force: true })
				}
			})
