// CPU attribution outside the frozen Convex function clock.
// node scripts/profile-perdoc.mjs [output.cpuprofile] [source-ref]
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
const root = resolve(import.meta.dirname, '..')
const output = resolve(process.argv[2] ?? join(mkdtempSync(join(tmpdir(), 'cvx-perdoc-results-')), 'relations.cpuprofile'))
mkdirSync(resolve(output, '..'), { recursive: true })
const temporary = mkdtempSync('/tmp/cvx-perdoc-profile-')
const esbuild = createRequire(join(root, 'package.json'))('esbuild')
try {
	const source = join(temporary, 'source')
	mkdirSync(source)
	execFileSync('tar', ['-x', '-C', source], {
		input: execFileSync('git', ['archive', process.argv[3] ?? '4032011', 'src'], {
			cwd: root,
			maxBuffer: 32 * 1024 * 1024,
		}),
	})
	const entry = join(temporary, 'entry.ts')
	writeFileSync(
		entry,
		readFileSync(join(root, 'scripts/bench/perdoc/profile.ts.template'), 'utf8').replaceAll(
			'__SOURCE__',
			join(source, 'src'),
		),
	)
	const bundle = `${output}.mjs`
	await esbuild.build({
		entryPoints: [entry],
		outfile: bundle,
		bundle: true,
		platform: 'node',
		format: 'esm',
		nodePaths: [join(root, 'node_modules')],
		external: ['node:*'],
		sourcemap: true,
	})
	execFileSync(process.execPath, [bundle, output], { stdio: 'inherit', timeout: 120000 })
	console.log(`CPU profile: ${output}`)
} finally {
	rmSync(temporary, { recursive: true, force: true })
}
