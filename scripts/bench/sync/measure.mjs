import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const config = JSON.parse(readFileSync('run-config.json', 'utf8'))
const subjects = ['browse', 'kit', 'plain'],
	sizes = [1, 10, 25]
let nonce = 0
async function call(kind, path, args) {
	const response = await fetch(`http://127.0.0.1:${config.port}/api/${kind}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path, args, format: 'json' }),
	})
	const result = await response.json()
	assert.equal(result.status, 'success', result.errorMessage)
	return result.value
}
for (let start = 0; start < 10000; start += 100)
	await call('mutation', 'seed:seed', { start, count: 100 })
const query = (subject, size) =>
	call('query', `${subject}:run`, {
		nonce: nonce++,
		filters: { active: true },
		paginationOpts: { numItems: size, cursor: null },
	})
for (const size of sizes) {
	const a = await query('browse', size)
	for (const subject of ['kit', 'plain']) {
		const b = await query(subject, size)
		assert.deepEqual(a.page, b.page)
		assert.equal(a.isDone, b.isDone)
	}
}
const percentile = (samples, p) =>
	[...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]
for (let run = 1; run <= 2; run++) {
	const state = {
		uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
		power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], { encoding: 'utf8' }).trim(),
	}
	console.log('Timing state', state)
	for (let warm = 0; warm < 20; warm++)
		for (const size of sizes) for (const subject of subjects) await query(subject, size)
	const samples = Object.fromEntries(
		sizes.flatMap((size) => subjects.map((subject) => [`${subject}/${size}`, []])),
	)
	for (let i = 0; i < 1000; i++)
		for (const size of sizes)
			for (let j = 0; j < subjects.length; j++) {
				const subject = subjects[(i + j) % subjects.length],
					start = performance.now()
				await query(subject, size)
				samples[`${subject}/${size}`].push(performance.now() - start)
			}
	const summary = Object.fromEntries(
		Object.entries(samples).map(([key, values]) => [
			key,
			{ n: values.length, p50: percentile(values, 0.5), p99: percentile(values, 0.99) },
		]),
	)
	writeFileSync(
		`${config.output}/server-${run}.json`,
		JSON.stringify(
			{
				state,
				rows: 10000,
				samples,
				summary,
				method: 'interleaved local HTTP wall time, unique nonce per request; nearest-rank ms',
			},
			null,
			2,
		),
	)
	console.log('Server run', run, summary)
}
