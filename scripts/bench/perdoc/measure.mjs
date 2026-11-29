/* oxlint-disable anti-slop/no-runtime-typeof -- The benchmark recursively compares JSON response representations. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

const config = JSON.parse(readFileSync(new URL('./run-config.json', import.meta.url)))
let nonce = 0
async function call(kind, name, args) {
	const response = await fetch(`http://127.0.0.1:${config.port}/api/${kind}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ path: name, args, format: 'json' }),
	})
	const data = await response.json()
	assert.equal(data.status, 'success', data.errorMessage ?? JSON.stringify(data))
	return data.value
}
// Cursor bytes change in rc.5; all page data and pagination metadata must still match.
function withoutCursorBytes(value) {
	if (Array.isArray(value)) return value.map(withoutCursorBytes)
	if (value && typeof value === 'object')
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				['continueCursor', 'splitCursor'].includes(key) && typeof item === 'string'
					? '<cursor>'
					: withoutCursorBytes(item),
			]),
		)
	return value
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
	for (const implementation of config.implementations) {
		probes.push({ name: `${implementation}/noop`, path: `${implementation}:noop`, args: {} })
		for (const numItems of [1, 10, 25])
			probes.push({
				name: `${implementation}/4/size-${numItems}`,
				path: `${implementation}:run`,
				args: { scenario: 4, cursor: null, numItems },
			})
		probes.push({
			name: `${implementation}/5`,
			path: `${implementation}:run`,
			args: { scenario: 5, cursor: null },
		})
	}
	for (const numItems of [1, 10, 25])
		assert.deepEqual(
			withoutCursorBytes(
				await call('query', 'A:run', {
					scenario: 4,
					numItems,
					cursor: null,
					full: true,
					nonce: nonce++,
				}),
			),
			withoutCursorBytes(
				await call('query', 'D:run', {
					scenario: 4,
					numItems,
					cursor: null,
					full: true,
					nonce: nonce++,
				}),
			),
		)
	const samples = Object.fromEntries(probes.map((p) => [p.name, []]))
	const warm = {}
	for (const p of probes) warm[p.name] = await call('query', p.path, queryArgs(p))
	for (const size of [1, 10, 25]) {
		assert.deepEqual(warm[`A/4/size-${size}`].page, warm[`B/4/size-${size}`].page)
		assert.deepEqual(warm[`A/4/size-${size}`].page, warm[`D/4/size-${size}`].page)
	}
	assert.deepEqual(warm['A/5'].page, warm['D/5'].page)
	assert.deepEqual(warm['A/5'].page, warm['B/5'].page)
	for (const implementation of config.implementations)
		for (const size of [1, 10, 25])
			assert.deepEqual(warm[`${implementation}/4/size-${size}`].page, warm[`A/4/size-${size}`].page)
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
		const record = {
			rows,
			name: p.name,
			p50: values[Math.ceil(values.length * 0.5) - 1],
			p99: values[Math.ceil(values.length * 0.99) - 1],
			counts: warm[p.name]?.counts ?? null,
			samples: samples[p.name],
		}
		results.push(record)
		console.log(JSON.stringify({ ...record, samples: undefined, counts: record.counts?.syscalls }))
	}
	writeFileSync(config.output, JSON.stringify({ ...config, results }, null, 2))
}

const cryptoSupport = { query: [], mutation: [] }
for (let pass = 0; pass < 2; pass++) {
	cryptoSupport.query.push(await call('query', 'crypto:querySupport', {}))
	if (pass === 0) cryptoSupport.queryCached = await call('query', 'crypto:querySupport', {})
	await call('mutation', 'crypto:invalidate', {})
	cryptoSupport.mutation.push(await call('mutation', 'crypto:mutationSupport', {}))
}
const cryptoBench = []
for (const algorithm of ['siv', 'siv-open', 'HMAC', 'AES-GCM', 'AES-CTR', 'AES-CBC']) {
	if (algorithm === 'HMAC' && !cryptoSupport.query[0].checks.hmac.ok) continue
	if (
		algorithm.startsWith('AES-') &&
		(!cryptoSupport.query[0].checks.hmac.ok || !cryptoSupport.query[0].checks[algorithm].ok)
	)
		continue
	for (const iterations of [1, 1000]) {
		for (const numItems of [1, 10, 25])
			assert.deepEqual(
				withoutCursorBytes(
					await call('query', 'A:run', {
						scenario: 4,
						numItems,
						cursor: null,
						full: true,
						nonce: nonce++,
					}),
				),
				withoutCursorBytes(
					await call('query', 'D:run', {
						scenario: 4,
						numItems,
						cursor: null,
						full: true,
						nonce: nonce++,
					}),
				),
			)
		const samples = []
		for (let repeat = 0; repeat < 10; repeat++) {
			const start = performance.now()
			await call('query', 'crypto:bench', { algorithm, iterations, nonce: nonce++ })
			samples.push(performance.now() - start)
		}
		const ordered = samples.toSorted((a, b) => a - b)
		cryptoBench.push({ algorithm, iterations, p50: ordered[4], p99: ordered.at(-1), samples })
	}
}
const report = JSON.parse(readFileSync(config.output))
writeFileSync(config.output, JSON.stringify({ ...report, cryptoSupport, cryptoBench }, null, 2))
