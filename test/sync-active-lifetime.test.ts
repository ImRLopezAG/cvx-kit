// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

// Retirement fencing is engine logic; SDK-specific authority and refusal paths run on both SDKs in
// sync-open-authority and sync-lazy-refusal.
for (const sdk of ['react'] as const)
	for (const retired of ['initial', 'peer-before-open', 'peer-after-open'] as const)
		for (const engine of ['held', 'loaded'] as const)
			for (const override of [false, true])
				test(`${sdk}: ${retired} retirement fences ${engine} engine publication (host channel ${override})`, () => {
					const directory = mkdtempSync(resolve(tmpdir(), 'sync-active-lifetime-'))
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
import { memoryAdapter, openedScopeRegistry } from ${JSON.stringify(resolve('src/sync.ts'))}
import { nativeClient } from ${JSON.stringify(resolve('test/fixture-sync/native-client.ts'))}
const tick = () => new Promise(resolve => setTimeout(resolve, 20))
const until = async (predicate, message) => {
 const deadline = Date.now() + 3000
 while (!predicate()) {
  assert.ok(Date.now() < deadline, message)
  await tick()
 }
}
let load, prepare
// The held loader affects engine execution, never query subscription startup.
globalThis.engineGate = new Promise(resolve => { load = resolve })
const preparation = new Promise(resolve => { prepare = resolve })
const net = nativeClient(${JSON.stringify(sdk)}), raw = memoryAdapter()
const queued = [], listeners = new Set()
const channel = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) }, publish(message) { queued.push(message) } }
const registry = openedScopeRegistry({ adapter: raw, deployment: 'active-test', channel })
await registry.activate('A')
if (${JSON.stringify(retired)} === 'initial') await registry.purgeOtherScopes({ keep: 'B' })
if (${JSON.stringify(retired)} === 'peer-before-open') {
 const peer = openedScopeRegistry({ adapter: raw, deployment: 'active-test', channel })
 await peer.purgeOtherScopes({ keep: 'B' }); peer.close()
}
const hostChannel = { subscribe() { return () => {} }, publish() {} }
const kit = createKit({ client: net.client, adapter: registry.adapter, scope: 'A', channel: ${JSON.stringify(override)} ? hostChannel : undefined,
 beforeScope: () => preparation })
const rows = kit.collection({ id: 'rows', query: 'active:rows' })
const frames = []
const off = rows.subscribeChanges(() => frames.push(rows.toArray.map(row => row._id)))
void rows.preload().catch(() => {})
net.open()
if (${JSON.stringify(engine)} === 'loaded') { load(); await tick() }
net.client.setAuth(async () => 'token', () => {})
await tick()
if (${JSON.stringify(retired)} === 'peer-after-open' || ${JSON.stringify(engine)} === 'held')
 await until(() => net.adds().length > 0, 'query registers independently of preparation')
if (net.adds().length) net.transition(net.adds().at(-1).queryId, 'success', [{ _id: 'retired-A' }])
await tick(); await tick()
if (${JSON.stringify(retired)} === 'peer-after-open') {
 // Prove the current lifetime opened before retiring it. Fixed ticks can let
 // asynchronous epoch capture observe the purge instead under machine load.
 await until(() => rows.toArray.some(row => row._id === 'retired-A'), 'scope opens before peer retirement')
 const peer = openedScopeRegistry({ adapter: raw, deployment: 'active-test', channel })
 await peer.purgeOtherScopes({ keep: 'B' }); peer.close()
 assert.ok(queued.length > 0, 'retirement notification is queued')
 assert.deepEqual(rows.toArray.map(row => row._id), ['retired-A'], 'successful open authority remains valid until notification')
 assert.equal(net.mutations().length, 0, 'no outbound handoff during held preparation')
 for (const message of queued) for (const listener of listeners) listener(message)
 await tick()
}
assert.deepEqual(rows.toArray, [], 'retirement must fence publication')
assert.notEqual(rows.utils.getState().status, 'live')
if (${JSON.stringify(retired)} !== 'peer-after-open')
 assert.ok(frames.every(frame => frame.length === 0), 'no transient retired publication')
prepare(); load(); await tick(); await tick()
assert.deepEqual(rows.toArray, [], 'hydration must retain the closed lifetime')
off.unsubscribe(); await kit.close().catch(() => {}); await net.client.close(); registry.close()
console.log('passed')
`,
						)
						expect(
							execFileSync('bun', ['--no-env-file', resolve(directory, 'probe.ts')], {
								encoding: 'utf8',
								timeout: 15000,
							}).trim(),
						).toBe('passed')
					} finally {
						rmSync(directory, { recursive: true, force: true })
					}
				})
