// Isolated real-backend attribution of request, document and cursor costs.
// node scripts/bench-perdoc.mjs [--rows 1000,10000] [--runs 50] [--experiments all]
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

import {
	localConvexEnvironment,
	assertIsolatedConvexFixture,
	assertLocalConvexState,
} from './convex-smoke-env.mjs'
import { runOwnedProcess, cleanupOwnedProcess } from './owned-process.mjs'

const args = process.argv.slice(2)
const settings = {
	rows: '1000,10000',
	runs: '50',
	prefetch: '100',
	output: join(mkdtempSync(join(tmpdir(), 'cvx-perdoc-results-')), 'results.json'),
	experiments: 'none',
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
assert.ok(
	Number.isSafeInteger(Number(settings.prefetch)) && Number(settings.prefetch) > 0,
	'--prefetch must be a positive integer',
)
assert.ok(['none', 'all'].includes(settings.experiments), '--experiments must be none or all')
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
async function cleanup() {
	for (const pid of processes) {
		const result = await cleanupOwnedProcess(pid)
		assert.equal(result.alive, false, 'Benchmark process group survived cleanup')
	}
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
	const engineTemplate = readFileSync(join(root, 'scripts/bench/perdoc/engine.ts.template'), 'utf8')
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
	// A is the current tree, D is the immutable rc.4 baseline, B is native Convex.
	const implementations = ['A', 'D', 'B']
	const base = join(fixture, 'lib-base')
	mkdirSync(base)
	const archive = execFileSync('git', ['archive', 'e0d394a', 'src'], {
		cwd: root,
		maxBuffer: 32 * 1024 * 1024,
	})
	execFileSync('tar', ['-x', '--strip-components=1', '-C', base], { input: archive })
	writeFileSync(
		join(fixture, 'convex/schema_base.ts'),
		schema.replaceAll('../lib-v2/', '../lib-base/'),
	)
	writeFileSync(
		join(fixture, 'convex/D.ts'),
		engineTemplate
			.replaceAll('../lib-v2/', '../lib-base/')
			.replace("from './schema'", "from './schema_base'")
			.replace('// ENGINE_FACTORY', 'createQueryEngine({ schema, relations }, options)'),
	)
	cpSync(join(root, 'scripts/bench/perdoc/measure.mjs'), join(fixture, 'measure.mjs'))
	writeFileSync(
		join(fixture, 'convex/B.ts'),
		readFileSync(join(fixture, 'convex/B.ts'), 'utf8').replaceAll(
			'.take(100)',
			'.take(numItems ?? 25)',
		),
	)
	if (settings.experiments === 'all') {
		for (const [label, directory] of [
			['E', 'lib-identity'],
			['F', 'lib-provenance'],
		]) {
			const destination = join(fixture, directory)
			cpSync(join(root, 'src'), destination, { recursive: true })
			if (label === 'E') {
				const file = join(destination, 'querying/cursors.ts')
				writeFileSync(
					file,
					readFileSync(file, 'utf8').replace(
						'async seal(raw: string, binding: CursorBinding): Promise<string> {',
						'async seal(raw: string, binding: CursorBinding): Promise<string> { return raw;',
					),
				)
			} else {
				const file = join(destination, 'querying/security.ts')
				writeFileSync(
					file,
					readFileSync(file, 'utf8')
						.replace(
							'const memo = new Map<string, GenericDocument | null>()',
							'const nativeTables = new WeakMap<GenericDocument, { table: string; id: string }>(); const memo = new Map<string, GenericDocument | null>()',
						)
						.replace(
							'if (!cap.reader.normalizeId(table, id))',
							'const origin = nativeTables.get(doc); if (!(origin?.table === table && origin.id === id) && !cap.reader.normalizeId(table, id))',
						)
						.replace(
							'if (next.done) return',
							'if (next.done) return; nativeTables.set(next.value, { table, id: next.value._id })',
						),
				)
			}
			writeFileSync(
				join(fixture, `convex/schema_${label}.ts`),
				schema.replaceAll('../lib-v2/', `../${directory}/`),
			)
			writeFileSync(
				join(fixture, `convex/${label}.ts`),
				engineTemplate
					.replaceAll('../lib-v2/', `../${directory}/`)
					.replace("from './schema'", `from './schema_${label}'`)
					.replace('// ENGINE_FACTORY', 'createQueryEngine({ schema, relations }, options)'),
			)
			implementations.push(label)
		}
	}
	// The archived rc.4 implementation needs its former dependency only inside this fixture.
	const legacyDeps = join(fixture, 'legacy-deps')
	execFileSync(
		'npm',
		['install', '--prefix', legacyDeps, '--no-audit', '--no-fund', '@noble/ciphers@2.4.0'],
		{ env, stdio: 'pipe' },
	)
	const legacyCursor = join(base, 'querying/cursors.ts')
	writeFileSync(
		legacyCursor,
		readFileSync(legacyCursor, 'utf8').replaceAll(
			"'@noble/ciphers/",
			"'../../legacy-deps/node_modules/@noble/ciphers/",
		),
	)
	// Count both async native and synchronous legacy transport operations in fixture copies.
	for (const directory of [
		'lib-v2',
		'lib-base',
		...(settings.experiments === 'all' ? ['lib-identity', 'lib-provenance'] : []),
	]) {
		const file = join(fixture, directory, 'querying/cursors.ts')
		writeFileSync(
			file,
			readFileSync(file, 'utf8')
				.replace(
					/(seal\(raw: string, binding: CursorBinding\): (?:Promise<string>|string) \{)/,
					'$1 if (globalThis.__cursorOperations) globalThis.__cursorOperations.seals++;',
				)
				.replace(
					/(open\(token: string, binding: CursorBinding\): (?:Promise<string>|string) \{)/,
					'$1 if (globalThis.__cursorOperations) globalThis.__cursorOperations.opens++;',
				)
				.replace(
					'checkDescriptors(binding)',
					'if (globalThis.__cursorOperations) globalThis.__cursorOperations.bindings++; checkDescriptors(binding)',
				),
		)
	}

	writeFileSync(
		join(fixture, 'convex/crypto.ts'),
		readFileSync(join(root, 'scripts/bench/perdoc/crypto.ts.template'), 'utf8').replaceAll(
			"'@noble/ciphers/",
			"'../legacy-deps/node_modules/@noble/ciphers/",
		),
	)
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
			sitePort: site,
			sourceDiff: execFileSync('git', ['diff', '--', 'src'], { cwd: root, encoding: 'utf8' }),
			implementations,
			sourceHead,
			base: 'e0d394a',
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
