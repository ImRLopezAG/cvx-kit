// Real local Convex ledger replay; browser driver: fixture-packed-sync-app/reconnect-browser.mjs.
// Automatic regression: node scripts/test-real-sync-reconnect.mjs <evidence-dir> working --run
// Pre-result baseline0d6c3d27: replace working with that revision and add --expect-red.
// Security baseline316a2329: --security --expect-unsafe (reconnect matrix remains green).
// Without --run, open the printed URL and call window.run(sdk, ledger) for interactive inspection.
import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { localConvexEnvironment } from './convex-smoke-env.mjs'
const root = resolve(import.meta.dirname, '..'),
	output = resolve(process.argv[2] ?? '/tmp/sync/phase29b-item0-backend')
mkdirSync(output, { recursive: true })
const fixture = mkdtempSync('/tmp/cvx-real-reconnect-'),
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
const revision = process.argv[3] ?? 'HEAD'
if (revision === 'working') cpSync(join(root, 'src'), join(fixture, 'lib'), { recursive: true })
else {
	const tar = execFileSync('git', ['archive', revision, 'src'], {
		cwd: root,
		maxBuffer: 32 * 1024 * 1024,
	})
	execFileSync('tar', ['-x', '-C', fixture], { input: tar })
	cpSync(join(fixture, 'src'), join(fixture, 'lib'), { recursive: true })
}
for (const name of ['schema', 'reconnect'])
	cpSync(
		join(root, `test/fixture-packed-sync-app/convex/${name}.ts.template`),
		join(fixture, `convex/${name}.ts`),
	)
cpSync(
	join(root, 'test/fixture-packed-sync-app/reconnect-browser.mjs'),
	join(fixture, 'browser.mjs'),
)
writeFileSync(
	join(fixture, 'package.json'),
	JSON.stringify({
		private: true,
		type: 'module',
		dependencies: { convex: '1.51.0' },
	}),
)
writeFileSync(
	join(fixture, 'convex.json'),
	JSON.stringify({ functions: 'convex/', aiFiles: { enabled: false } }),
)
writeFileSync(
	join(fixture, 'tsconfig.json'),
	JSON.stringify({
		compilerOptions: {
			target: 'ES2022',
			module: 'ESNext',
			moduleResolution: 'Bundler',
			skipLibCheck: true,
			noEmit: true,
		},
		include: ['convex/**/*.ts'],
	}),
)
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
	modulusLength: 2048,
})
const jwk = {
	...publicKey.export({ format: 'jwk' }),
	kid: 'fixture',
	alg: 'RS256',
	use: 'sig',
}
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
		sub: 'reconnect-fixture',
		aud: 'fixture',
		iat: Math.floor(Date.now() / 1000),
		exp: Math.floor(Date.now() / 1000) + 3600,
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
const backend = spawn(
	process.execPath,
	[
		join(root, 'node_modules/convex/bin/main.js'),
		'dev',
		'--typecheck=disable',
		'--local-backend-version',
		version,
	],
	{ cwd: fixture, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
)
const stopBackend = () => {
	try {
		process.kill(-backend.pid, 'SIGTERM')
	} catch (error) {
		if (error.code !== 'ESRCH') throw error
	}
}
let log = ''
for (const stream of [backend.stdout, backend.stderr])
	stream.on('data', (b) => {
		log += b
		writeFileSync(join(output, 'backend.log'), log)
	})
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
let server
try {
	const end = Date.now() + 180000
	while (!log.includes('Convex functions ready')) {
		if (Date.now() > end || backend.exitCode !== null) throw Error(log)
		await delay(300)
	}
	const config = JSON.parse(
		readFileSync(join(fixture, '.convex/local/default/config.json'), 'utf8'),
	)
	writeFileSync(
		join(output, 'fixture.json'),
		JSON.stringify(
			{
				fixture,
				revision,
				head: execFileSync('git', ['rev-parse', revision === 'working' ? 'HEAD' : revision], {
					cwd: root,
					encoding: 'utf8',
				}).trim(),
				backend: version,
				ports: config.ports,
			},
			null,
			2,
		),
	)
	if (process.argv.includes('--fixture-tsc')) {
		writeFileSync(
			join(output, 'fixture-tsc.log'),
			execFileSync(join(root, 'node_modules/.bin/tsc'), ['--noEmit'], {
				cwd: fixture,
				encoding: 'utf8',
			}),
		)
	}
	writeFileSync(
		join(output, 'source-sha256.json'),
		JSON.stringify(
			Object.fromEntries(
				['server.ts', 'server-ledger.ts'].map((name) => [
					name,
					createHash('sha256')
						.update(readFileSync(join(fixture, 'lib/sync', name)))
						.digest('hex'),
				]),
			),
			null,
			2,
		),
	)
	const bundle = await build({
		entryPoints: [join(fixture, 'browser.mjs')],
		bundle: true,
		write: false,
		platform: 'browser',
		format: 'esm',
	})
	const js = bundle.outputFiles[0].text
	const configuration = {
		url: `http://127.0.0.1:${config.ports.cloud}`,
		adminKey: config.adminKey,
		token,
	}
	server = createServer(async (req, res) => {
		if (req.method === 'POST') {
			let body = ''
			for await (const chunk of req) body += chunk
			const data = JSON.parse(body)
			if (data.kind === 'security') {
				writeFileSync(join(output, 'security.json'), JSON.stringify(data, null, 2))
				res.end('ok')
				return
			}
			const counts = new Map()
			for (const row of data.snapshots.at(-1).server)
				counts.set(row.index, (counts.get(row.index) ?? 0) + 1)
			data.verification = {
				expected: 39,
				applications: data.snapshots.at(-1).server.length,
				exactlyOnce: counts.size === 39 && [...counts.values()].every((n) => n === 1),
				allResolved: data.outcomes.every((x) => x.status === 'resolved'),
			}
			writeFileSync(
				join(output, `${data.sdk}-${data.ledger ? 'ledger' : 'noledger'}.json`),
				JSON.stringify(data, null, 2),
			)
			res.end('ok')
			return
		}
		res.setHeader('Content-Type', req.url === '/browser.js' ? 'text/javascript' : 'text/html')
		res.end(
			req.url === '/browser.js'
				? js
				: `<html><body>Real Convex reconnect fixture<script type="module">import {runReconnect,runSecurity} from '/browser.js';window.security=async()=>{const result=await runSecurity(${JSON.stringify(configuration)});await fetch('/',{method:'POST',body:JSON.stringify(result)});return result.probes;};window.run=async(sdk,ledger)=>{const result=await runReconnect({...${JSON.stringify(configuration)},sdk,ledger});await fetch('/',{method:'POST',body:JSON.stringify(result)});return {sdk,ledger,pending:result.outcomes.filter(x=>x.status==='pending'),rejected:result.outcomes.filter(x=>x.status==='rejected'),applications:result.snapshots.at(-1).server.length};};</script></body></html>`,
		)
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	console.log(
		JSON.stringify({
			url: `http://127.0.0.1:${server.address().port}`,
			fixture,
			output,
			revision,
		}),
	)
	for (const signal of ['SIGTERM', 'SIGINT'])
		process.on(signal, () => {
			server.close()
			authServer.close()
			stopBackend()
			process.exit()
		})
	if (process.argv.includes('--run')) {
		const { chromium } = await import('@playwright/test')
		const browser = await chromium.launch({ headless: true })
		try {
			const security = process.argv.includes('--security')
				? (async () => {
						const page = await browser.newPage()
						await page.goto(`http://127.0.0.1:${server.address().port}`)
						await page.waitForFunction(() => !!window.security)
						return page.evaluate(() => window.security())
					})()
				: Promise.resolve()
			const results = await Promise.all(
				['simple', 'react'].flatMap((sdk) =>
					[true, false].map(async (ledger) => {
						const page = await browser.newPage()
						await page.goto(`http://127.0.0.1:${server.address().port}`)
						await page.waitForFunction(() => !!window.run)
						return page.evaluate(({ sdk, ledger }) => window.run(sdk, ledger), {
							sdk,
							ledger,
						})
					}),
				),
			)
			await security
			writeFileSync(
				join(output, 'automatic-browser-results.json'),
				JSON.stringify(results, null, 2),
			)
			console.log(
				execFileSync(
					process.execPath,
					[
						join(root, 'scripts/check-real-sync-reconnect.mjs'),
						output,
						process.argv.includes('--expect-red') ? 'red' : 'green',
						...(process.argv.includes('--security')
							? [
									'--security',
									...(process.argv.includes('--expect-unsafe') ? ['--expect-unsafe'] : []),
								]
							: []),
					],
					{ encoding: 'utf8' },
				),
			)
		} finally {
			await browser.close()
		}
	} else await new Promise(() => {})
} finally {
	server?.close()
	authServer.close()
	stopBackend()
}
