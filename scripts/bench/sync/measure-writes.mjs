import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const config = JSON.parse(readFileSync('run-config.json', 'utf8'))
async function call(path, args, type = 'mutation') {
	const r = await fetch(`http://127.0.0.1:${config.port}/api/${type}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path, args, format: 'json' }),
	})
	const result = await r.json()
	assert.equal(result.status, 'success', result.errorMessage)
	return result.value
}
const { fingerprint } = await call('writes:definition', {}, 'query')
const subjects = ['owned', 'hand', 'plain'],
	ids = {}
const hit = {}
for (const subject of subjects) {
	ids[subject] = await call('writes:target', {})
	const issuedAt = Date.now()
	hit[subject] = {
		id: ids[subject],
		title: 'hit',
		_sync: { issuedAt, key: `${issuedAt}:${subject}-hit` },
	}
	if (subject === 'owned') hit[subject]._sync.fingerprint = fingerprint
	await call(`writes:${subject}`, hit[subject])
}
const state = {
	uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
	power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], { encoding: 'utf8' }).trim(),
}
const cells = subjects.flatMap((subject) =>
	['new', 'hit'].map((mode) => ({ subject, mode, key: `${subject}/${mode}` })),
)
const samples = Object.fromEntries(cells.map((c) => [c.key, []]))
for (let iteration = 0; iteration < 1020; iteration++)
	for (let offset = 0; offset < cells.length; offset++) {
		const cell = cells[(offset + iteration) % cells.length],
			issuedAt = Date.now()
		const args =
			cell.mode === 'hit'
				? hit[cell.subject]
				: {
						id: ids[cell.subject],
						title: `v-${iteration}`,
						_sync: { issuedAt, key: `${issuedAt}:${cell.subject}-${iteration}` },
					}
		if (cell.subject === 'owned') args._sync.fingerprint = fingerprint
		const start = performance.now()
		await call(`writes:${cell.subject}`, args)
		if (iteration >= 20) samples[cell.key].push(performance.now() - start)
	}
const percentile = (a, p) => [...a].sort((a, b) => a - b)[Math.ceil(a.length * p) - 1]
const summary = Object.fromEntries(
	Object.entries(samples).map(([key, a]) => [
		key,
		{ n: a.length, p50: percentile(a, 0.5), p99: percentile(a, 0.99) },
	]),
)
const comparisons = Object.fromEntries(
	['new', 'hit'].flatMap((mode) =>
		['hand', 'plain'].map((base) => [
			`${mode}/owned-vs-${base}`,
			{
				p50Ratio: summary[`owned/${mode}`].p50 / summary[`${base}/${mode}`].p50,
				p99Ratio: summary[`owned/${mode}`].p99 / summary[`${base}/${mode}`].p99,
				p50Difference: summary[`owned/${mode}`].p50 - summary[`${base}/${mode}`].p50,
				p99Difference: summary[`owned/${mode}`].p99 - summary[`${base}/${mode}`].p99,
			},
		]),
	),
)
writeFileSync(
	`${config.output}/server-writes.json`,
	JSON.stringify({ state, backend: 'real local Convex', summary, comparisons }, null, 2),
)
console.log(JSON.stringify({ state, summary, comparisons }, null, 2))
