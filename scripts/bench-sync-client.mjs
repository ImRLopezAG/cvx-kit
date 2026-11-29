import { createRequire } from 'node:module'
import { mkdtempSync, symlinkSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'
const root = resolve(import.meta.dirname, '..'),
	output = resolve(process.argv[2] ?? '/tmp/sync/bench')
mkdirSync(output, { recursive: true })
const dir = mkdtempSync('/tmp/sync-client-loader-')
symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
const { build } = createRequire(import.meta.url)('esbuild')
await build({
	absWorkingDir: root,
	entryPoints: ['scripts/bench/sync/client.ts'],
	outfile: join(dir, 'client.mjs'),
	bundle: true,
	platform: 'node',
	format: 'esm',
	packages: 'external',
	target: 'esnext',
	logLevel: 'error',
})
execFileSync(process.execPath, [join(dir, 'client.mjs'), output], {
	stdio: 'inherit',
	timeout: 1200000,
})
