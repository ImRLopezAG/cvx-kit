import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Build first. Measure the actual publishable artifact with the same gate and budgets.
const root = resolve(import.meta.dirname, '..')
const temporary = mkdtempSync(join(tmpdir(), 'cvx-packed-tree-shaking-'))
try {
	const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
	execFileSync(
		'bun',
		['--no-env-file', 'pm', 'pack', '--ignore-scripts', '--destination', temporary],
		{
			cwd: root,
			stdio: 'pipe',
		},
	)
	execFileSync(
		process.execPath,
		[
			join(root, 'scripts/check-tree-shaking.mjs'),
			join(temporary, `${manifest.name}-${manifest.version}.tgz`),
			'--output',
			process.env.CVX_TREE_SHAKING_OUTPUT ?? join(temporary, 'results.json'),
		],
		{ cwd: root, stdio: 'inherit' },
	)
} finally {
	rmSync(temporary, { recursive: true, force: true })
}
