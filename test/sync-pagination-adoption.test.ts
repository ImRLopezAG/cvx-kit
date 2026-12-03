// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

for (const sdk of ['simple', 'react'] as const) {
		test(`${sdk}: hydration preserves native pagination availability`, () => {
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
const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope:'A', auth:false })
const rows = kit.collection({ id:'rows', query:makeFunctionReference('rows:page'), pageSize:2 })
const observer = rows.subscribeChanges(() => {})
net.open()
net.transition(net.adds()[0].queryId, 'success', {page:[{_id:'live'}], continueCursor:'next', isDone:false})
for(let i=0;i<8;i++) await tick()
assert.equal(rows.utils.getState().hasMore, true)
const frames=[]
const stop = rows.utils.subscribeState(() => frames.push(rows.utils.getState()))
const shellSync = rows.config.sync
load()
for(let i=0;i<15;i++) await tick()
assert.notEqual(rows.config.sync, shellSync, 'the engine must hydrate before checking adoption')
assert.deepEqual(rows.toArray.map(row=>row._id), ['live'])
assert.equal(rows.utils.getState().hasMore, true)
assert.equal(frames.some(frame=>frame.status==='live' && !frame.hasMore), false, 'hydration must preserve current cursor availability in every state frame')
stop();observer.unsubscribe();await kit.close();await net.client.close()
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
