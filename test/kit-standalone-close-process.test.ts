// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

test('offline and closed standalone queues stay idle and the terminal caller lets Bun exit', () => {
	// A subprocess deadline catches microtask starvation and Bun spinning on an
	// unresolved top-level caller; an in-process timeout cannot cover both.
	const result = spawnSync(
		'bun',
		[fileURLToPath(new URL('./fixture-sync/standalone-close-process.ts', import.meta.url))],
		{
			encoding: 'utf8',
			timeout: 3000,
		},
	)
	expect({
		error: result.error?.message,
		output: result.stdout,
		stderr: result.stderr,
		status: result.status,
	}).toEqual({
		error: undefined,
		output:
			'offline flush settled\nclose settled\nidle work bounded\ncaller settled\nreplayed once\n',
		stderr: '',
		status: 0,
	})
})
