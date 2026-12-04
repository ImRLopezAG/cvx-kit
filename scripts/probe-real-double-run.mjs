// Attributes every server run of a mutation across a mid-burst socket restart (phase 36).
// Real local Convex backend, a TCP proxy delaying every chunk 500 ms each way, Chromium,
// N tabs of the same viewer, 14 writes 800 ms apart from tab 1, every socket closed at 4.2 s.
// usage: node scripts/probe-real-double-run.mjs <evidence-dir> [--runs=15] [--tabs=2]
//        [--cases=kit,plain,alt,control,control2] [--ledger=both|on|off] [--parallel=2]
//        [--revision=working] [--conflict] [--busy=<loop iterations>]
// --conflict: every write of one run also increments that run's counter (writes conflict).
// --busy: a CPU loop in the handler so writes from two sessions overlap on the server.
// Analysis: python3 -I scripts/probe-real-double-run-analyze.py <evidence-dir>
import { generateKeyPairSync, sign } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	symlinkSync,
	appendFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createServer } from 'node:http'
import { createConnection, createServer as createTcpServer } from 'node:net'
import { build } from 'esbuild'
import { localConvexEnvironment } from './convex-smoke-env.mjs'

const root = resolve(import.meta.dirname, '..')
const output = resolve(process.argv[2] ?? '/tmp/sync/phase36-probe')
const flag = (name, fallback) =>
	process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback
const RUNS = Number(flag('runs', 15)),
	TABS = Number(flag('tabs', 2)),
	PARALLEL = Number(flag('parallel', 2)),
	CASES = flag('cases', 'kit,plain,alt,control').split(','),
	LEDGER = flag('ledger', 'both'),
	revision = flag('revision', 'working'),
	DELAY = Number(flag('delay', 500)),
	CONFLICT = process.argv.includes('--conflict'),
	BUSY = Number(flag('busy', 0))
mkdirSync(output, { recursive: true })
const fixture = mkdtempSync('/tmp/cvx-double-run-'),
	fixtureHome = join(fixture, 'home'),
	version = 'precompiled-2026-11-16-80befbc'
mkdirSync(fixtureHome)
mkdirSync(join(fixture, 'convex'))
cpSync(
	join(homedir(), '.cache/convex/binaries', version),
	join(fixtureHome, '.cache/convex/binaries', version),
	{ recursive: true },
)
symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir')
if (revision === 'working') cpSync(join(root, 'src'), join(fixture, 'lib'), { recursive: true })
else {
	const tar = execFileSync('git', ['archive', revision, 'src'], { cwd: root, maxBuffer: 64 << 20 })
	execFileSync('tar', ['-x', '-C', fixture], { input: tar })
	cpSync(join(fixture, 'src'), join(fixture, 'lib'), { recursive: true })
}
writeFileSync(
	join(fixture, 'convex/schema.ts'),
	`import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'
import { syncEngineTable } from '../lib/sync/server'
export default defineSchema({
	effects: defineTable({ run: v.string(), writeId: v.string(), kind: v.string(), tab: v.number(), fn: v.string() }).index('by_run', ['run']),
	counter: defineTable({ run: v.string(), n: v.number() }).index('by_run', ['run']),
	sync_engine: syncEngineTable(),
})
`,
)
writeFileSync(
	join(fixture, 'convex/probe.ts'),
	`import { mutation, query, type MutationCtx } from './_generated/server'
import { v } from 'convex/values'
import { syncEngineMutation } from '../lib/sync/server'
const args = { run: v.string(), writeId: v.string(), kind: v.string(), tab: v.number() }
type Input = { run: string; writeId: string; kind: string; tab: number }
// Every handler run logs its arguments; the insert is the effect that commits or not.
const record = (fn: string) => async (ctx: MutationCtx, input: Input) => {
	console.log('probe-run ' + JSON.stringify({ fn, ...input }))
	${BUSY ? `let spin = 0; for (let i = 0; i < ${BUSY}; i++) spin += i % 7; if (spin < 0) throw new Error('unreachable')` : ''}
	${CONFLICT ? "const c = await ctx.db.query('counter').withIndex('by_run', (q) => q.eq('run', input.run)).first(); if (c) await ctx.db.patch(c._id, { n: c.n + 1 }); else await ctx.db.insert('counter', { run: input.run, n: 1 })" : ''}
	await ctx.db.insert('effects', { ...input, fn })
	return input.writeId
}
export const plainA = mutation({ args, returns: v.string(), handler: record('plainA') })
export const plainB = mutation({ args, returns: v.string(), handler: record('plainB') })
export const ledgerWrite = syncEngineMutation(mutation)({ args, returns: v.string(), handler: record('ledgerWrite') })
export const rows = query({
	args: { run: v.string() },
	handler: (ctx, { run }) => ctx.db.query('effects').withIndex('by_run', (q) => q.eq('run', run)).take(200),
})
`,
)
cpSync(
	join(root, 'test/fixture-packed-sync-app/double-run-browser.mjs'),
	join(fixture, 'browser.mjs'),
)
writeFileSync(
	join(fixture, 'package.json'),
	JSON.stringify({ private: true, type: 'module', dependencies: { convex: '1.51.0' } }),
)
writeFileSync(
	join(fixture, 'convex.json'),
	JSON.stringify({ functions: 'convex/', aiFiles: { enabled: false } }),
)
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }
const authServer = createServer((req, res) => {
	res.setHeader('Content-Type', 'application/json')
	res.end(JSON.stringify({ keys: [jwk] }))
})
await new Promise((r) => authServer.listen(0, '127.0.0.1', r))
const issuer = `http://127.0.0.1:${authServer.address().port}`
const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url')
const jwtBody =
	encode({ alg: 'RS256', typ: 'JWT', kid: 'fixture' }) +
	'.' +
	encode({
		iss: issuer,
		sub: 'probe-viewer',
		aud: 'fixture',
		iat: Math.floor(Date.now() / 1000),
		exp: Math.floor(Date.now() / 1000) + 6 * 3600,
	})
const token =
	jwtBody + '.' + sign('RSA-SHA256', Buffer.from(jwtBody), privateKey).toString('base64url')
writeFileSync(
	join(fixture, 'convex/auth.config.ts'),
	`export default {providers:[{type:'customJwt',issuer:'${issuer}',jwks:'${issuer}/jwks',algorithm:'RS256',applicationID:'fixture'}]}`,
)
const env = {
	...localConvexEnvironment({ ...process.env, HOME: fixtureHome }),
	CONVEX_VERSION_API_ORIGIN: 'http://127.0.0.1:1',
}
const owned = []
const own = (child) => {
	owned.push(child)
	appendFileSync(join(output, 'pids.txt'), `${child.pid}\n`)
	return child
}
const backend = own(
	spawn(
		process.execPath,
		[
			join(root, 'node_modules/convex/bin/main.js'),
			'dev',
			'--typecheck=disable',
			'--tail-logs=disable',
			'--local-backend-version',
			version,
		],
		{ cwd: fixture, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
	),
)
const stopAll = () => {
	for (const child of owned)
		try {
			process.kill(-child.pid, 'SIGTERM')
		} catch (error) {
			if (error.code !== 'ESRCH') console.error(error)
		}
}
let log = ''
for (const stream of [backend.stdout, backend.stderr])
	stream.on('data', (b) => {
		log += b
		writeFileSync(join(output, 'backend.log'), log)
	})
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
let server, proxy
try {
	const end = Date.now() + 240000
	while (!log.includes('Convex functions ready')) {
		if (Date.now() > end || backend.exitCode !== null) throw Error(log)
		await delay(300)
	}
	const config = JSON.parse(
		readFileSync(join(fixture, '.convex/local/default/config.json'), 'utf8'),
	)
	// Function log with arguments: every completed or failed execution, as JSONL.
	const logs = own(
		spawn(
			process.execPath,
			[join(root, 'node_modules/convex/bin/main.js'), 'logs', '--success', '--jsonl'],
			{
				cwd: fixture,
				env,
				detached: true,
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		),
	)
	let logText = ''
	logs.stdout.on('data', (b) => {
		logText += b
		appendFileSync(join(output, 'function-log.jsonl'), b)
	})
	logs.stderr.on('data', (b) => appendFileSync(join(output, 'function-log.stderr'), b))
	// The trial's proxy: every chunk released in arrival order, DELAY ms after it arrived.
	proxy = createTcpServer((client) => {
		const upstream = createConnection({ host: '127.0.0.1', port: config.ports.cloud })
		const pipe = (from, to) => {
			let last = Promise.resolve()
			from.on('data', (chunk) => {
				const due = delay(DELAY)
				last = Promise.all([last, due]).then(() => {
					if (!to.destroyed) to.write(chunk)
				})
			})
			from.on('end', () => last.then(() => to.end()))
			from.on('error', () => to.destroy())
		}
		pipe(client, upstream)
		pipe(upstream, client)
	})
	await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
	const proxied = `http://127.0.0.1:${proxy.address().port}`
	const direct = `http://127.0.0.1:${config.ports.cloud}`
	const bundle = await build({
		entryPoints: [join(fixture, 'browser.mjs')],
		bundle: true,
		write: false,
		platform: 'browser',
		format: 'esm',
		define: { 'process.env.NODE_ENV': '"development"' },
	})
	const js = bundle.outputFiles[0].text
	server = createServer((req, res) => {
		res.setHeader('Content-Type', req.url === '/browser.js' ? 'text/javascript' : 'text/html')
		res.end(
			req.url === '/browser.js'
				? js
				: `<html><body>probe<script type="module">import {openTab} from '/browser.js';window.openTab=openTab;</script></body></html>`,
		)
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const page = `http://127.0.0.1:${server.address().port}/`
	writeFileSync(
		join(output, 'fixture.json'),
		JSON.stringify(
			{
				fixture,
				revision,
				head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
				backend: version,
				ports: config.ports,
				proxied,
				RUNS,
				TABS,
				DELAY,
				CONFLICT,
				BUSY,
			},
			null,
			2,
		),
	)
	const { ConvexHttpClient } = await import('convex/browser')
	const { makeFunctionReference } = await import('convex/server')
	const http = new ConvexHttpClient(direct, { logger: false })
	const { chromium } = await import('@playwright/test')
	const browser = await chromium.launch({ headless: true })
	// control2: no kit; even writes are plain calls from tab 2's own client, odd ones from tab 1,
	// the plain-Convex equivalent of a kit write delivered by another tab.
	const kindsFor = (name) =>
		Array.from({ length: 14 }, (_, i) =>
			name === 'kit'
				? 'kit'
				: name === 'plain'
					? 'plain'
					: name === 'alt'
						? i % 2 === 0
							? 'kit'
							: 'plain'
						: i % 2 === 0
							? 'plain'
							: 'plainB',
		)
	const jobs = []
	for (const name of CASES)
		for (const ledger of LEDGER === 'both' ? [false, true] : [LEDGER === 'on'])
			for (let run = 0; run < RUNS; run++) jobs.push({ name, ledger, run })
	const runOne = async ({ name, ledger, run: index }) => {
		const run = `${name}-${ledger ? 'L' : 'N'}-${index}-${crypto.randomUUID().slice(0, 8)}`
		const context = await browser.newContext()
		try {
			const pages = []
			for (let tab = 1; tab <= TABS; tab++) {
				const p = await context.newPage()
				await p.goto(page)
				await p.waitForFunction(() => !!window.openTab)
				await p.evaluate(
					async (cfg) => {
						window.__s = await window.openTab(cfg)
					},
					{
						url: proxied,
						token,
						mode: name.startsWith('control') ? 'control' : 'kit',
						ledger,
						tab,
						store: { run, name: `probe-${run}` },
					},
				)
				pages.push(p)
			}
			await delay(4000)
			const kinds = kindsFor(name)
			// control3: as control2, but tab 2 sends each write together with tab 1's next one.
			const onTab = (i) =>
				name.startsWith('control') && name !== 'control' && i % 2 === 0 && pages[1] ? 1 : 0
			const at = (i) => (name === 'control3' && onTab(i) === 1 ? (i + 1) * 800 : i * 800)
			await Promise.all(
				pages.map((p, t) =>
					p.evaluate(
						({ run, kinds, mine, times }) =>
							kinds.forEach((kind, i) => {
								if (mine.includes(i))
									setTimeout(() => window.__s.issue(i, kind, `${run}#${i}`), times[i])
							}),
						{
							run,
							kinds,
							mine: kinds.map((_, i) => i).filter((i) => onTab(i) === t),
							times: kinds.map((_, i) => at(i)),
						},
					),
				),
			)
			await delay(4200)
			for (const p of pages) await p.evaluate(() => window.__s.cut())
			await pages[0]
				.waitForFunction(
					(n) => window.__s.writes.length === n && window.__s.settled(),
					kinds.filter((_, i) => onTab(i) === 0).length,
					{ timeout: 45000 },
				)
				.catch(() => {})
			if (pages[1])
				await pages[1]
					.waitForFunction(() => window.__s.settled(), null, { timeout: 45000 })
					.catch(() => {})
			await delay(2500)
			const tabs = []
			for (const p of pages) tabs.push(await p.evaluate(() => window.__s.dump()))
			const effects = await http.query(makeFunctionReference('probe:rows'), { run })
			const record = { name, ledger, index, run, tabs, effects }
			appendFileSync(join(output, 'runs.jsonl'), JSON.stringify(record) + '\n')
			const extra = effects.length - 14
			console.log(
				`${name} ledger=${ledger} #${index}: effects ${effects.length}${extra ? ` (EXTRA ${extra})` : ''}`,
			)
		} catch (error) {
			console.log(`${name} ledger=${ledger} #${index}: ERROR ${error?.message}`)
			appendFileSync(join(output, 'errors.txt'), `${run}: ${error?.stack}\n`)
		} finally {
			await context.close()
		}
	}
	const queue = [...jobs]
	await Promise.all(
		Array.from({ length: PARALLEL }, async () => {
			while (queue.length) await runOne(queue.shift())
		}),
	)
	await delay(3000)
	await browser.close()
	writeFileSync(join(output, 'done.txt'), String(logText.length))
} finally {
	server?.close()
	proxy?.close()
	authServer.close()
	stopAll()
}
