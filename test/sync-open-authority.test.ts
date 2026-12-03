// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

for (const sdk of ['simple', 'react'] as const)
	for (const engine of ['held', 'loaded'] as const)
		for (const scenario of [
			'held-open',
			'changed-identity',
			'ready-open',
			'callback-sync',
		] as const)
			test(`${sdk} ${engine}: ${scenario} lifetime authority`, () => {
				const directory = mkdtempSync(resolve(tmpdir(), 'sync-open-authority-'))
				try {
					const sourceRoot = process.env.SYNC_AUTHORITY_SOURCE ?? resolve('src')
					const source = readFileSync(resolve(sourceRoot, 'sync/lazy.ts'), 'utf8')
						.replace(
							"loading = import('./collection')",
							"loading = globalThis.engineGate.then(() => import('./collection'))",
						)
						.replace(
						/(['"])(\.{1,2}\/[^'"]+)\1/g,
							(_match, quote, name) => quote + resolve(sourceRoot, 'sync', name) + quote,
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
import { memoryAdapter, openedScopeRegistry } from ${JSON.stringify(resolve(sourceRoot, 'sync.ts'))}
import { nativeClient } from ${JSON.stringify(resolve('test/fixture-sync/native-client.ts'))}
const task = () => new Promise(resolve => setImmediate(resolve))
const drain = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const until = async (predicate, label) => {
 const deadline = Date.now() + 2500
 while (!predicate() && Date.now() < deadline) await task()
 assert.ok(predicate(), label)
}
let load, prepare, releaseRead
const preparation = new Promise(resolve => { prepare = resolve })
const readGate = new Promise(resolve => { releaseRead = resolve })
globalThis.engineGate = new Promise(resolve => { load = resolve })
const net = nativeClient(${JSON.stringify(sdk)}), raw = memoryAdapter()
let reads = 0, hold = false
const original = raw.withScopeEpoch.bind(raw)
raw.withScopeEpoch = (...args) => {
 const bound = original(...args)
 return { ...bound, pending: async (...args) => {
  reads++
  if (hold) await readGate
  return bound.pending(...args)
 } }
}
const registry = openedScopeRegistry({ adapter: raw, deployment: 'open-authority' })
await registry.activate('A')
hold = true
const kit = createKit({ client: net.client, adapter: registry.adapter, scope: 'A', beforeScope: () => preparation })
const rows = kit.collection({ id: 'rows', query: 'open:rows' })
const initialSync = rows.config.sync
const frames = []
const off = rows.subscribeChanges(() => frames.push(rows.toArray.map(row => row._id)))
void rows.preload().catch(() => {})
if (${JSON.stringify(engine)} === 'loaded') {
 load()
 await until(() => rows.config.sync !== initialSync, 'engine hydration completed')
}
await until(() => reads > 0, 'durable ACTIVE read started while opening')
net.open()
let forcedRefresh = false, finishRefresh
const refresh = new Promise(resolve => { finishRefresh = resolve })
net.client.setAuth(({ forceRefreshToken }) => {
 if ((${JSON.stringify(scenario)} === 'ready-open' || ${JSON.stringify(scenario)} === 'callback-sync') && forceRefreshToken) { forcedRefresh = true; return refresh }
 return Promise.resolve('token-A')
}, () => {})
await task()
await until(() => net.adds().length > 0, 'query registers while open authority is pending')
const id = net.adds().at(-1).queryId
if ((${JSON.stringify(scenario)} === 'ready-open' || ${JSON.stringify(scenario)} === 'callback-sync')) {
 hold = false; releaseRead(); await task(); await drain()
 const openedReads = reads
 net.transition(id, 'success', [{ _id: 'current-A' }])
 if (${JSON.stringify(scenario)} === 'callback-sync')
  assert.deepEqual(rows.toArray.map(row => row._id), ['current-A'], 'ready answer publishes in its SDK callback before token refresh can withhold it')
 await drain()
 assert.deepEqual(rows.toArray.map(row => row._id), ['current-A'], 'ready authority publishes without storage or preparation')
 assert.equal(reads, openedReads, 'server answer must not start another durable ACTIVE read')
 assert.ok(forcedRefresh, 'native SDK starts forced refresh after its eligible first answer')
 net.transition(id, 'success', [{ _id: 'newest-A' }])
 await drain()
 assert.deepEqual(rows.toArray.map(row => row._id), ['newest-A'])
 assert.equal(reads, openedReads, 'subsequent answer reuses open authority')
} else {
 net.transition(id, 'success', [{ _id: 'waiting-A' }])
 await drain()
 assert.deepEqual(rows.toArray, [], 'shell and engine wait for durable open authority')
 assert.ok(frames.every(frame => frame.length === 0), 'no transient publication before authority')
 if (${JSON.stringify(scenario)} === 'changed-identity') {
  net.client.setAuth(async () => 'token-B', () => {})
  await task()
 }
 hold = false; releaseRead(); await task(); await drain()
 if (${JSON.stringify(scenario)} === 'changed-identity') {
  assert.deepEqual(rows.toArray, [], 'old answer cannot cross a genuinely different identity applied during open read')
  assert.notEqual(rows.utils.getState().status, 'live')
  assert.ok(frames.every(frame => frame.length === 0), 'no transient old-viewer publication')
 } else {
  assert.deepEqual(rows.toArray.map(row => row._id), ['waiting-A'], 'eligible current answer publishes when open authority passes')
  assert.equal(rows.utils.getState().status, 'live')
 }
}
assert.equal(net.mutations().length, 0)
assert.deepEqual(await raw.entries('A'), [], 'held preparation prevents durable snapshot effects')
finishRefresh('token-A'); prepare(); load()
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
