import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

const config = JSON.parse(readFileSync(new URL('./run-config.json', import.meta.url)))
const url = `http://127.0.0.1:${config.port}`
let nonce = 0
async function call(kind, name, args) {
	const response = await fetch(`${url}/api/${kind}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path: name, args, format: 'json' }),
	})
	const data = await response.json()
	assert.equal(data.status, 'success', data.errorMessage ?? JSON.stringify(data))
	return data.value
}
const query = (implementation, scenario, cursor = null) =>
	call('query', `${implementation}:run`, { scenario, cursor, nonce: nonce++ })
const results = []
let seeded = 0
for (const rows of config.rows) {
	const seedStart = performance.now()
	while (seeded < rows) {
		const count = Math.min(100, rows - seeded)
		await call('mutation', 'seed:seed', { start: seeded, count })
		seeded += count
		// Stay below the local backend's 4 MiB/s write limit; excluded from query timings.
		await setTimeout(100)
	}
	console.log(
		`Seeded ${rows} parents in ${((performance.now() - seedStart) / 1000).toFixed(1)}s (excluded)`,
	)
	for (let scenario = 1; scenario <= 6; scenario++) {
		const cursors = Object.fromEntries(config.implementations.map((name) => [name, null]))
		if (scenario === 6) {
			for (let page = 0; page < 20; page++) {
				const pages = []
				for (const name of config.implementations) {
					const result = await query(name, 2, cursors[name])
					assert.equal(result.isDone, false)
					cursors[name] = result.cursor
					pages.push(result.page)
				}
				for (const page of pages.slice(1)) assert.deepEqual(page, pages[0])
			}
		}
		const warmed = []
		for (const name of config.implementations)
			warmed.push(await query(name, scenario, cursors[name]))
		for (const result of warmed.slice(1))
			assert.deepEqual(result.page, warmed[0].page, `equivalence ${rows}/${scenario}`)
		if (scenario === 5) {
			assert.ok(['row-budget', 'native-limit'].includes(warmed[0].completeness))
			assert.ok(warmed[0].counts.documents <= 256)
		}
		const samples = Object.fromEntries(config.implementations.map((name) => [name, []]))
		// Rotate first implementation to avoid making one implementation always pay first-call effects.
		for (let run = 0; run < config.runs; run++) {
			const order = [
				...config.implementations.slice(run % config.implementations.length),
				...config.implementations.slice(0, run % config.implementations.length),
			]
			for (const name of order) {
				const start = performance.now()
				const result = await query(name, scenario, cursors[name])
				const milliseconds = performance.now() - start
				assert.deepEqual(result.page, warmed[0].page)
				samples[name].push({ milliseconds, counts: result.counts })
			}
		}
		for (const name of config.implementations) {
			const values = samples[name]
			const percentile = (key, fraction) =>
				values.map((s) => s[key]).sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]
			const record = {
				rows,
				scenario,
				implementation: name,
				p50: percentile('milliseconds', 0.5),
				p99: percentile('milliseconds', 0.99),

				counts: values[0].counts,
				samples: values,
			}
			assert.ok(
				values.every((value) => JSON.stringify(value.counts) === JSON.stringify(record.counts)),
				'read counts changed',
			)
			results.push(record)
			console.log(JSON.stringify({ ...record, samples: undefined }))
		}
		writeFileSync(config.output, JSON.stringify({ ...config, results }, null, 2))
	}
}
