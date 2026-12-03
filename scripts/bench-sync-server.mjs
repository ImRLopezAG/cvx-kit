// Same isolated local-backend lifecycle and pinned executable as bench-perdoc.
import assert from 'node:assert/strict'
import {
	cpSync,
	readFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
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
const root = resolve(import.meta.dirname, '..'),
	output = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), 'sync-server-results-')))
mkdirSync(output, { recursive: true })
console.log('Evidence:', output)
const fixture = mkdtempSync('/tmp/cvx-sync-bench-'),
	fixtureHome = join(fixture, 'home')
mkdirSync(fixtureHome)
const backendVersion = 'precompiled-2026-11-16-80befbc'
const cached = join(homedir(), '.cache/convex/binaries', backendVersion)
if (existsSync(cached))
	cpSync(cached, join(fixtureHome, '.cache/convex/binaries', backendVersion), { recursive: true })
const env = {
	...localConvexEnvironment({ PATH: process.env.PATH, HOME: fixtureHome, TMPDIR: '/tmp', CI: '1' }),
	CONVEX_VERSION_API_ORIGIN: 'http://127.0.0.1:1',
}
const processes = new Set()
async function cleanup() {
	for (const pid of processes) {
		const result = await cleanupOwnedProcess(pid)
		assert.equal(result.alive, false)
	}
	rmSync(fixture, { recursive: true, force: true })
}
for (const signal of ['SIGINT', 'SIGTERM'])
	process.once(signal, () => {
		void cleanup().finally(() => process.exit(1))
	})
async function port() {
	const server = createServer()
	await new Promise((done) => server.listen(0, '127.0.0.1', done))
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
	assert.equal(result.cleanup?.alive, false)
	assert.equal(result.code, 0, result.stderr + '\n' + result.stdout)
	assert.equal(result.timedOut, false)
	return result
}
try {
	assertIsolatedConvexFixture(
		fixture,
		join(fixtureHome, '.convex/anonymous-convex-backend-state/anonymous-agent'),
	)
	symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
	cpSync(join(root, 'src'), join(fixture, 'lib'), { recursive: true })
	mkdirSync(join(fixture, 'convex'))
	writeFileSync(
		join(fixture, 'package.json'),
		JSON.stringify({ private: true, type: 'module', dependencies: { convex: '1.51.0' } }),
	)
	writeFileSync(
		join(fixture, 'convex.json'),
		JSON.stringify({ functions: 'convex/', aiFiles: { enabled: false } }),
	)
	for (const name of ['schema', 'writes'])
		cpSync(join(root, `scripts/bench/sync/${name}.ts.template`), join(fixture, `convex/${name}.ts`))
	cpSync(join(root,'scripts/bench/sync/measure-writes.mjs'),join(fixture,'measure.mjs'))
	const cloud = await port()
	let site = await port()
	while (site === cloud) site = await port()
	writeFileSync(join(fixture, 'run-config.json'), JSON.stringify({ port: cloud, output }))
	await convex([
		'dev',
		'--once',
		'--typecheck=disable',
		'--local-cloud-port',
		String(cloud),
		'--local-site-port',
		String(site),
	])
	// Verify the owner's proposed name against the actual backend, then restore the legal schema.
	const schemaPath=join(fixture,'convex/schema.ts'), legal=readFileSync(schemaPath,'utf8')
	writeFileSync(schemaPath,legal.replace('sync_engine:', '__sync_engine:'))
	const invalid=await runOwnedProcess({command:process.execPath,args:['node_modules/convex/bin/main.js','dev','--once','--typecheck=disable','--local-backend-version',backendVersion],cwd:fixture,env,timeoutMs:180000,onSpawn:pid=>processes.add(pid)})
	assert.notEqual(invalid.code,0,'leading underscore table must be refused by Convex')
	assert.match(invalid.stdout+invalid.stderr,/__sync_engine/,'the backend must identify the proposed table')
	writeFileSync(join(output,'reserved-table.log'),invalid.stdout+'\n'+invalid.stderr)
	writeFileSync(schemaPath,legal)
	assertLocalConvexState(fixture)
	if (process.argv.includes('--prepare-only')) { console.log('Legal schema deployed; reserved table rejected'); } else {
	const result = await convex(
		['dev', '--once', '--typecheck=disable', '--start', 'node measure.mjs'],
		1200000,
	)
	writeFileSync(join(output, 'server-backend.log'), result.stdout + '\n' + result.stderr)
	console.log(result.stdout)
	}
} finally {
	await cleanup()
}
