// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

// auth is off and the epoch fence lives in the lazy shell, so the SDK is incidental.
for (const sdk of ['react'] as const) {
	test(`${sdk}: opening scope captures its epoch before a collection is consumed`, async () => {
		const net = nativeClient(sdk)
		let captures = 0
		const adapter = {
			...memoryAdapter(),
			async scopeEpoch() {
				++captures
				return 5
			},
		}
		const kit = createKit({ client: net.client, adapter, scope: null, beforeScope() {} })
		try {
			expect(captures).toBe(0)
			void kit.setScope('A').catch(() => {})
			expect(captures).toBe(1)
		} finally {
			net.open()
			await kit.close()
			await net.client.close()
		}
	})
	for (const scenario of [
		'retired-handoff',
		'stale-retirement',
		'pending-epoch',
		'pending-retirement',
	]) {
		test(`${sdk}: lazy native display fences ${scenario}`, () => {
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
await import(${JSON.stringify(resolve('src/sync/collection.ts'))})
const tick = () => new Promise(resolve => setImmediate(resolve))
let load
globalThis.engineGate = new Promise(resolve => { load = resolve })
const net = nativeClient(${JSON.stringify(sdk)})
const adapter = memoryAdapter(), listeners = new Set()
adapter.channel = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) }, publish() {} }
let resolveEpoch
adapter.scopeEpoch = () => ${JSON.stringify(scenario)}.startsWith('pending-')
 ? new Promise(resolve => { resolveEpoch = resolve }) : Promise.resolve(5)
const kit = createKit({ client: net.client, adapter, scope: 'A', auth: false, beforeScope() {} })
const rows = kit.collection({ id: 'rows', query: makeFunctionReference('rows:list'),
 mutations: { send: makeFunctionReference('rows:send') }, queries: { fetch: makeFunctionReference('rows:fetch') } })
const { awaitSync } = rows.utils, { send } = rows.mutations, { fetch } = rows.queries
void rows.preload().catch(() => {})
net.open()
net.transition(net.adds()[0].queryId, 'success', [{ _id: 'live' }])
await tick()
if (${JSON.stringify(scenario)}.startsWith('pending-')) {
 assert.deepEqual(rows.toArray, [], 'unknown epoch must not authorize display')
 if (${JSON.stringify(scenario)} === 'pending-retirement') {
  for (const listener of [...listeners]) listener({ scope:'A', identity:null, kind:'retire', origin:'peer', epoch:6 })
  load()
  for (let i=0; i<5; i++) await tick()
  assert.deepEqual(rows.toArray, [], 'hydration must retain pending epoch fence')
 }
 resolveEpoch(5)
 await tick()
 if (${JSON.stringify(scenario)} === 'pending-epoch') assert.deepEqual(rows.toArray.map(row => row._id), ['live'])
} else {
 assert.deepEqual(rows.toArray.map(row => row._id), ['live'])
 for (const listener of [...listeners]) listener({ scope:'A', identity:null, kind:'retire', origin:'peer', epoch: ${scenario === 'stale-retirement' ? 4 : 6} })
 await tick()
 if (${JSON.stringify(scenario)} === 'stale-retirement') {
  assert.deepEqual(rows.toArray.map(row => row._id), ['live'], 'stale retirement cannot close current lifetime')
 } else {
  assert.deepEqual(rows.toArray, [])
  assert.equal(rows.utils.getState().status, 'closed')
  await assert.rejects(awaitSync(), { name:'ScopeRetiredError' })
  const earlyReply = send({})
  await assert.rejects(earlyReply.stored, { name:'ScopeRetiredError' })
  await assert.rejects(earlyReply, { name:'ScopeRetiredError' })
  await assert.rejects(fetch({}), { name:'ScopeRetiredError' })
 }
}
load()
for (let i=0; i<10; i++) await tick()
net.transition(net.adds().at(-1).queryId, 'success', [{ _id:'after' }])
for (let i=0; i<5; i++) await tick()
if (${JSON.stringify(scenario)} === 'retired-handoff' || ${JSON.stringify(scenario)} === 'pending-retirement') {
 assert.deepEqual(rows.toArray, [], 'engine must not resurrect retired source')
 assert.equal(rows.utils.getState().status, 'closed')
 await assert.rejects(awaitSync(), { name:'ScopeRetiredError' })
 const reply = send({})
 await assert.rejects(reply.stored, { name:'ScopeRetiredError' })
 await assert.rejects(reply, { name:'ScopeRetiredError' })
 await assert.rejects(fetch({}), { name:'ScopeRetiredError' })
 await assert.rejects(rows.loadMore(), { name:'ScopeRetiredError' })
 await assert.rejects(rows.utils.refresh(), { name:'ScopeRetiredError' })
 await assert.rejects(rows.utils.flushWrites(), { name:'ScopeRetiredError' })
 assert.equal(net.mutations().length, 0)
} else {
 assert.deepEqual(rows.toArray.map(row => row._id), ['after'])
 assert.equal(rows.utils.getState().status, 'live')
}
await kit.close().catch(() => {})
await net.client.close()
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
}
