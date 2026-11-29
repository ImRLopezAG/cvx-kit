// Fresh Node process per sample; interleaved browser-ESM bundles defining equivalent endpoints.
import { createRequire } from 'node:module'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
const root = resolve(import.meta.dirname, '..'),
	output = resolve(process.argv[2] ?? '/tmp/sync/bench')
mkdirSync(output, { recursive: true })
const dir = mkdtempSync('/tmp/sync-load-bench-')
mkdirSync(join(dir, 'convex'))
symlinkSync(join(root, 'src'), join(dir, 'lib'), 'dir')
symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
for (const name of ['schema', 'browse', 'kit'])
	cpSync(join(root, `scripts/bench/sync/${name}.ts.template`), join(dir, `convex/${name}.ts`))
const { build } = createRequire(import.meta.url)('esbuild')
const bytes = {}
for (const subject of ['browse', 'kit']) {
	const target = join(dir, `${subject}.mjs`)
	const result = await build({
		entryPoints: [join(dir, `convex/${subject}.ts`)],
		outfile: target,
		bundle: true,
		platform: 'browser',
		format: 'esm',
		conditions: ['convex', 'module'],
		target: 'esnext',
		minifySyntax: true,
		minifyIdentifiers: true,
		metafile: true,
		logLevel: 'error',
	})
	bytes[subject] = Object.values(result.metafile.outputs)[0].bytes
}
const loader = join(dir, 'load.mjs')
writeFileSync(
	loader,
	'const start=performance.now();const m=await import(process.argv[2]);globalThis.keep=m;console.log(JSON.stringify(performance.now()-start))\n',
)
const sample = (subject) =>
	JSON.parse(
		execFileSync(
			process.execPath,
			['--no-warnings', loader, pathToFileURL(join(dir, `${subject}.mjs`)).href],
			{ encoding: 'utf8' },
		),
	)
for (let i = 0; i < 5; i++) for (const subject of ['browse', 'kit']) sample(subject)
const state = {
	uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
	power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], { encoding: 'utf8' }).trim(),
}
console.log('Load timing state', state)
const samples = { browse: [], kit: [] }
for (let i = 0; i < 200; i++)
	for (const subject of i % 2 ? ['kit', 'browse'] : ['browse', 'kit'])
		samples[subject].push(sample(subject))
const percentile = (values, p) =>
	[...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]
const summary = Object.fromEntries(
	Object.entries(samples).map(([name, values]) => [
		name,
		{ n: values.length, p50: percentile(values, 0.5), p99: percentile(values, 0.99) },
	]),
)
writeFileSync(
	join(output, 'module-load.json'),
	JSON.stringify(
		{
			state,
			bytes,
			samples,
			summary,
			method: 'fresh Node process; browser ESM; interleaved; import wall ms; nearest rank',
		},
		null,
		2,
	),
)
console.log(summary, bytes)
