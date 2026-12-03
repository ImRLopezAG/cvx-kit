// Local-only diagnosis of SQLite range materialization and native stream batching.
// node scripts/bench-scan.mjs [--rows 1000,10000,100000] [--runs 15] [--prefetch 100]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extractV1, V1_COMMIT } from './bench/v1-source.mjs'
import {
	localConvexEnvironment,
	assertIsolatedConvexFixture,
	assertLocalConvexState,
} from './convex-smoke-env.mjs'
import { runOwnedProcess, cleanupOwnedProcess } from './owned-process.mjs'

const args = process.argv.slice(2)
const settings = {
	rows: '1000,10000,100000',
	runs: '15',
	prefetch: '100',
	output: join(mkdtempSync(join(tmpdir(), 'cvx-scan-results-')), 'results.json'),
}
for (let i = 0; i < args.length; i += 2) {
	const key = args[i].replace(/^--/, '')
	assert.ok(Object.hasOwn(settings, key) && args[i + 1], `Unknown or missing option: ${args[i]}`)
	settings[key] = args[i + 1]
}
const rows = settings.rows.split(',').map(Number)
assert.ok(
	rows.length &&
		rows.every((n, i) => Number.isSafeInteger(n) && n >= 525 && (i === 0 || n > rows[i - 1])),
	'--rows must be increasing integers >=525 (deep page needs 525 rows)',
)
const runs = Number(settings.runs)
assert.ok(Number.isSafeInteger(runs) && runs >= 1, '--runs must be a positive integer')
assert.ok(Number.isSafeInteger(Number(settings.prefetch)) && Number(settings.prefetch) > 0, '--prefetch must be a positive integer')
const output = resolve(settings.output)
mkdirSync(resolve(output, '..'), { recursive: true })
const root = resolve(import.meta.dirname, '..')
const fixture = mkdtempSync('/tmp/cvx-data-bench-')
const fixtureHome = join(fixture, 'home')
mkdirSync(fixtureHome)
const env = {
	...localConvexEnvironment({
		PATH: process.env.PATH,
		HOME: fixtureHome,
		TMPDIR: '/tmp',
		CI: '1',
	}),
	CONVEX_VERSION_API_ORIGIN: 'http://127.0.0.1:1',
	DEFAULT_QUERY_PREFETCH: settings.prefetch,
}
const processes = new Set()
// Pin the backend as well as the client. Copy only a cached executable, never user state.
const backendVersion = 'precompiled-2026-11-16-80befbc'
const cachedBinary = join(homedir(), '.cache/convex/binaries', backendVersion)
if (existsSync(cachedBinary)) {
	cpSync(cachedBinary, join(fixtureHome, '.cache/convex/binaries', backendVersion), {
		recursive: true,
	})
}
let v1
async function cleanup() {
	for (const pid of processes) {
		const result = await cleanupOwnedProcess(pid)
		assert.equal(result.alive, false, 'Benchmark process group survived cleanup')
	}
	v1?.cleanup?.()
	rmSync(fixture, { recursive: true, force: true })
}
for (const signal of ['SIGINT', 'SIGTERM'])
	process.once(signal, () => {
		void cleanup().finally(() => process.exit(1))
	})
async function port() {
	const server = createServer()
	await new Promise((done, fail) => {
		server.once('error', fail)
		server.listen(0, '127.0.0.1', done)
	})
	const value = server.address().port
	await new Promise((done) => server.close(done))
	return value
}
async function convex(args, timeoutMs = 180000) {
	const result = await runOwnedProcess({
		command: process.execPath,
		args: ['node_modules/convex/bin/main.js', ...args, '--local-backend-version', backendVersion],
		cwd: fixture,
		env,
		timeoutMs,
		onSpawn: (pid) => processes.add(pid),
	})
	assert.equal(result.cleanup?.alive, false, 'Convex process group survived cleanup')
	assert.equal(result.code, 0, `Local Convex failed: ${result.stderr}\n${result.stdout}`)
	assert.equal(result.timedOut, false, 'Local Convex timed out')
	return result
}
try {
	assertIsolatedConvexFixture(
		fixture,
		join(fixtureHome, '.convex/anonymous-convex-backend-state/anonymous-agent'),
	)
	mkdirSync(join(fixture, 'convex'))
	symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
	cpSync(join(root, 'src'), join(fixture, 'lib-v2'), { recursive: true })
	writeFileSync(
		join(fixture, 'package.json'),
		JSON.stringify({ private: true, type: 'module', dependencies: { convex: '1.51.0' } }),
	)
	writeFileSync(
		join(fixture, 'convex.json'),
		JSON.stringify({ functions: 'convex/', aiFiles: { enabled: false } }),
	)
	const templates = join(root, 'scripts/bench/scan')
	const schema = readFileSync(join(templates, 'schema.ts.template'), 'utf8')
	writeFileSync(join(fixture, 'convex/schema.ts'), schema)
	const engineTemplate = readFileSync(join(templates, 'engine.ts.template'), 'utf8')
	writeFileSync(
		join(fixture, 'convex/A.ts'),
		engineTemplate.replace(
			'// ENGINE_FACTORY',
			'createQueryEngine({ schema, relations }, options)',
		),
	)
	for (const [template, target] of [
		['manual', 'B'],
		['observed', 'observed'],
		['seed', 'seed'],
		['native', 'N'],
	]) {
		cpSync(join(templates, `${template}.ts.template`), join(fixture, `convex/${target}.ts`))
	}
	v1 = extractV1(['src'])
	const implementations = ['A', 'B']
	if (v1.reason) {
		console.log(`C skipped: ${v1.reason}`)
	} else {
		implementations.push('C')
		cpSync(join(v1.root, 'src'), join(fixture, 'lib-v1'), { recursive: true })
		const legacySchema = schema
			.replace(
				"import { k } from '../lib-v2/k'",
				"import { z } from 'zod'\nimport { zid } from '../lib-v1/zod-table'\nconst k = { number: z.number, string: z.string, id: zid }",
			)
			.replace(
				"import { kTable } from '../lib-v2/table'",
				"import { zodTable } from '../lib-v1/zod-table'\nconst kTable = (name, fields, options = {}) => zodTable(name, () => fields, options)",
			)
			.replaceAll('../lib-v2/relations', '../lib-v1/relations')
		writeFileSync(join(fixture, 'convex/schema_v1.ts'), legacySchema)
		const legacyQuery = engineTemplate
			.replaceAll('../lib-v2/querying', '../lib-v1/querying')
			.replace("from './schema'", "from './schema_v1'")
			.replace('// ENGINE_FACTORY', 'createQueryEngine({ schema, relations, ...options })')
		writeFileSync(join(fixture, 'convex/C.ts'), legacyQuery)
	}
	cpSync(join(templates, 'measure.mjs'), join(fixture, 'measure.mjs'))
	const cloud = await port()
	let site = await port()
	while (site === cloud) site = await port()
	const sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], {
		cwd: root,
		encoding: 'utf8',
	}).trim()
	writeFileSync(
		join(fixture, 'run-config.json'),
		JSON.stringify({
			rows,
			runs,
			prefetch: Number(settings.prefetch),
			output,
			port: cloud,
			implementations,
			sourceHead,
			v1: v1.reason ?? V1_COMMIT,
			convex: '1.51.0',
			backendVersion,
			measurement:
				'native API document deliveries and getDocumentSize payload bytes; not backend storage I/O',
		}),
	)
	console.log(
		`Benchmark: rows=${rows}, runs=${runs}, implementations=${implementations}; output=${output}`,
	)
	await convex([
		'dev',
		'--once',
		'--typecheck=disable',
		'--local-cloud-port',
		String(cloud),
		'--local-site-port',
		String(site),
	])
	assertLocalConvexState(fixture)
	const local = JSON.parse(readFileSync(join(fixture, '.convex/local/default/config.json')))
	assert.equal(local.ports.cloud, cloud)
	assert.equal(local.ports.site, site)
	const result = await convex(
		['dev', '--once', '--typecheck=disable', '--start', 'node measure.mjs'],
		1200000,
	)
	console.log(result.stdout)
} finally {
	await cleanup()
}
