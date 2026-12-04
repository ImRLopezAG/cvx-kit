import { build } from 'esbuild'
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'
const directory = mkdtempSync(join(tmpdir(), 'cvx-write-harness-'))
try {
	symlinkSync(resolve('node_modules'), join(directory, 'node_modules'), 'dir')
	const output = join(directory, 'workload.mjs')
	await build({
		entryPoints: ['scripts/bench-sync-writes-workload.ts'],
		outfile: output,
		bundle: true,
		platform: 'node',
		packages: 'external',
		format: 'esm',
		target: 'node26',
	})
	execFileSync('node', [output, ...process.argv.slice(2)], { stdio: 'inherit' })
} finally {
	rmSync(directory, { recursive: true, force: true })
}
