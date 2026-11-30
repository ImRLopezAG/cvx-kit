import assert from 'node:assert/strict'
import { jsonToConvex } from 'convex/values'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const config = JSON.parse(readFileSync('run-config.json', 'utf8'))
async function call(path, args, duplicate = false) {
	const r = await fetch(`http://127.0.0.1:${config.port}/api/mutation`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path, args, format: 'json' }),
	})
	const result = await r.json()
	assert.equal(result.status, duplicate ? 'error' : 'success', result.errorMessage)
	if (duplicate)
		assert.deepEqual(jsonToConvex(result.errorData), { _sync: 'already-applied', ...args._sync })
	return result.value
}
const subjects = ['plain', 'ledger', 'duplicate'],
	ids = {}
for (const subject of subjects) ids[subject] = await call('writes:target', {})
const clientId = crypto.randomUUID()
await call('writes:ledger', {
	id: ids.duplicate,
	_sync: { clientId: 'duplicate-' + clientId, seq: 1 },
})
const state = {
	uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
	power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], { encoding: 'utf8' }).trim(),
}
console.log('Timing state', state)
const samples = Object.fromEntries(subjects.map((s) => [s, []]))
for (let round = 0; round < 1020; round++)
	for (let offset = 0; offset < subjects.length; offset++) {
		const s = subjects[(round + offset) % subjects.length],
			args = { id: ids[s] }
		if (s !== 'plain')
			args._sync = {
				clientId: s === 'duplicate' ? 'duplicate-' + clientId : clientId,
				seq: s === 'duplicate' ? 1 : round + 1,
			}
		const start = performance.now()
		await call(s === 'duplicate' ? 'writes:ledger' : 'writes:' + s, args, s === 'duplicate')
		if (round >= 20) samples[s].push(performance.now() - start)
	}
const pct = (a, p) => [...a].sort((a, b) => a - b)[Math.ceil(a.length * p) - 1]
const summary = Object.fromEntries(
	subjects.map((s) => [
		s,
		{ n: samples[s].length, p50: pct(samples[s], 0.5), p99: pct(samples[s], 0.99) },
	]),
)
const comparisons = Object.fromEntries(
	subjects
		.slice(1)
		.map((s) => [
			s,
			{
				p50Ratio: summary[s].p50 / summary.plain.p50,
				p99Ratio: summary[s].p99 / summary.plain.p99,
				p50Difference: summary[s].p50 - summary.plain.p50,
				p99Difference: summary[s].p99 - summary.plain.p99,
			},
		]),
)
const report = {
	state,
	method:
		'real local backend, HTTP call wall time; fixed benchmark identity; 20 warmups, 1000 rotated measured samples each; ledger adds indexed read and write, duplicate adds indexed read and control-error acknowledgement only',
	summary,
	comparisons,
	samples,
}
writeFileSync(`${config.output}/server-writes.json`, JSON.stringify(report, null, 2))
console.log(JSON.stringify({ summary, comparisons }))
