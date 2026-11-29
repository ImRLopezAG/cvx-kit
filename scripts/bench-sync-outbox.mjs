import { build } from 'esbuild'
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
const directory = mkdtempSync('/tmp/sync-outbox-bench-')
try {
	symlinkSync(resolve('node_modules'), join(directory, 'node_modules'), 'dir')
	const output = join(directory, 'run.mjs')
	await build({
		entryPoints: ['scripts/bench-sync-outbox-workload.ts'],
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
