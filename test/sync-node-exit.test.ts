// @vitest-environment node
import { test, expect } from 'vite-plus/test'
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

test('an unconsumed default idle source does not keep a Node process alive', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'sync-exit-'))
	try {
		const outfile = join(directory, 'sync.mjs')
		await build({
			entryPoints: [resolve('src/sync.ts')],
			outfile,
			bundle: true,
			format: 'esm',
			platform: 'node',
		})
		const child = spawnSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import {kitCollection} from ${JSON.stringify(pathToFileURL(outfile).href)}; kitCollection({id:'timer',query:'test:list',client:{onUpdate(){return ()=>{}}},scope:'timer'}); console.log('ready')`,
			],
			{ encoding: 'utf8', timeout: 2500 },
		)
		expect(child.stdout).toContain('ready')
		expect(child.error).toBeUndefined()
		expect(child.status).toBe(0)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})
