import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

const config = JSON.parse(readFileSync(new URL('./run-config.json', import.meta.url)))
let nonce = 0
async function call(kind, name, args) {
 const response = await fetch(`http://127.0.0.1:${config.port}/api/${kind}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ path: name, args, format: 'json' }),
 })
 const data = await response.json()
 assert.equal(data.status, 'success', data.errorMessage ?? JSON.stringify(data))
 return data.value
}
const results = []
function queryArgs(probe) {
 const args = { ...probe.args }
 if (!probe.noNonce) args.nonce = nonce++
 return args
}
let seeded = 0
for (const rows of config.rows) {
 while (seeded < rows) {
  const count = Math.min(100, rows - seeded)
  await call('mutation', 'seed:seed', { start: seeded, count })
  seeded += count
  await setTimeout(100)
 }
 console.log(`Seeded ${rows}`)
 const probes = []
 for (const mode of ['page', 'take', 'first', 'index', 'index-take', 'asc', 'desc', 'iterator', 'bucket', 'construct', 'three', 'take-99', 'take-100', 'take-101', 'take-128', 'take-256', 'iterate-99', 'iterate-100', 'iterate-101', 'iterate-128', 'iterate-256'])
  probes.push({ name: `native/${mode}`, path: 'N:run', args: { mode, proxy: false, table: 'parents' } })
 probes.push({ name: 'native/page/proxy', path: 'N:run', args: { mode: 'page', proxy: true, table: 'parents' } })
 probes.push({ name: 'native/iterate-256/proxy', path: 'N:run', args: { mode: 'iterate-256', proxy: true, table: 'parents' } })
 probes.push({ name: 'native/three/proxy', path: 'N:run', args: { mode: 'three', proxy: true, table: 'parents' } })
 probes.push({ name: 'native/page/untouched', path: 'N:run', args: { mode: 'page', proxy: false, table: 'untouched' } })
 probes.push({ name: 'native/index/untouched', path: 'N:run', args: { mode: 'index', proxy: false, table: 'untouched' } })
 probes.push({ name: 'native/page/no-nonce', path: 'N:run', args: { mode: 'page', proxy: false, table: 'parents' }, noNonce: true })
 for (const implementation of config.implementations)
  for (const scenario of [1, 2, 4, 5]) probes.push({ name: `${implementation}/${scenario}`, path: `${implementation}:run`, args: { scenario, cursor: null } })
 for (const implementation of ['A', 'B']) {
  probes.push({ name: `${implementation}/noop`, path: `${implementation}:noop`, args: {} })
  for (const numItems of [1, 10, 25]) probes.push({ name: `${implementation}/4/size-${numItems}`, path: `${implementation}:run`, args: { scenario: 4, cursor: null, numItems } })
 }
 const samples = Object.fromEntries(probes.map(p => [p.name, []]))
 const warm = {}
 for (const p of probes) warm[p.name] = await call('query', p.path, queryArgs(p))
 for (const scenario of [1, 2, 4, 5]) {
  for (const implementation of config.implementations.slice(1))
   assert.deepEqual(warm[`${implementation}/${scenario}`].page, warm[`A/${scenario}`].page)
 }
 for (let run = 0; run < config.runs; run++) {
  const order = [...probes.slice(run % probes.length), ...probes.slice(0, run % probes.length)]
  for (const p of order) {
   const start = performance.now()
   const value = await call('query', p.path, queryArgs(p))
   const ms = performance.now() - start
   assert.deepEqual(value, warm[p.name])
   samples[p.name].push(ms)
  }
 }
 for (const p of probes) {
  const values = samples[p.name].toSorted((a, b) => a - b)
  const record = { rows, name: p.name, p50: values[Math.ceil(values.length * .5) - 1], p99: values.at(-1), counts: warm[p.name]?.counts ?? null, samples: samples[p.name] }
  results.push(record)
  console.log(JSON.stringify({ ...record, samples: undefined }))
 }
 writeFileSync(config.output, JSON.stringify({ ...config, results }, null, 2))
}
