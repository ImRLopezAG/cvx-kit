// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

test('manifest discovers constructor-owned queries, leaves arbitrary handlers exact, and checks staleness', () => {
	const dir = mkdtempSync('/tmp/sync-manifest-')
	symlinkSync(resolve('node_modules'), join(dir, 'node_modules'))
	const output = join(dir, 'manifest.ts')
	const querying = resolve('src/querying.ts')
	const fixture = resolve('test/browse-query.test.ts')
	// Use the real browse fixture definitions without importing its tests at generation time.
	const source = readFileSync(fixture, 'utf8')
		.split("test('browseQuery owns")[0]
		.replace("import { expect, test } from 'vite-plus/test'", '')
		.replaceAll("'../src/", `'${resolve('src')}/`)
	writeFileSync(
		join(dir, 'items.ts'),
		source +
			`\nexport const browse = browseQuery(definition)\nexport { ping } from '${resolve('test/fixture-sync/writes.ts')}'\nimport { tableMutation } from '${querying}'\nexport const rename = tableMutation({ schema, relations, table: 'items', operation: 'patch', fields: { name: k.string() }, receipts: 'syncReceipts', lifetimeMs: 60000, context: host => ({ db: host.db, scope: 'trusted' }) })\nexport { arbitrary } from '${resolve('test/fixture-sync/counterexample.ts')}'\n`,
	)
	const args = ['tools/sync-manifest/index.mjs', dir, '--out', output, '--querying', querying]
	try {
		execFileSync('bun', args, { encoding: 'utf8' })
		const generated = readFileSync(output, 'utf8')
		expect(generated).toContain('unsafeTrustGeneratedSyncManifest')
		expect(generated).toContain('"items:browse"')
		expect(generated).toContain('"eligibility": "coverage"')
		expect(generated).toContain('"items:arbitrary"')
		expect(generated).toContain('"eligibility": "exact"')
		expect(generated).toContain('"items:rename"')
		expect(generated).toContain('"eligibility": "write"')
		expect(generated).toContain('"items:ping"')
		expect(generated).toContain('"eligibility": "opaque"')
		expect(generated).not.toContain('src/querying')
		execFileSync('bun', [...args, '--check'], { encoding: 'utf8' })
		writeFileSync(output, generated + '// stale\n')
		const check = spawnSync('bun', [...args, '--check'], { encoding: 'utf8' })
		expect(check.status).toBe(1)
		expect(check.stderr).toContain('stale')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('manifest skips test fixtures, honors ignore globs and names a subdirectory from the functions root', () => {
	const dir = mkdtempSync('/tmp/sync-manifest-root-')
	const api = join(dir, 'apps/convex/src/api'),
		output = join(dir, 'manifest.ts')
	const querying = resolve('src/querying.ts')
	mkdirSync(join(api, '__tests__'), { recursive: true })
	symlinkSync(resolve('node_modules'), join(dir, 'node_modules'))
	writeFileSync(join(dir, 'convex.json'), JSON.stringify({ functions: 'apps/convex/src/' }))
	const source = `export { arbitrary as customers } from '${resolve('test/fixture-sync/counterexample.ts')}'`
	writeFileSync(join(api, 'sync.ts'), source)
	for (const name of [
		'__tests__/helper.ts',
		'bad.fixture.ts',
		'bad.test.ts',
		'bad.spec.ts',
		'ignored.ts',
		'also-ignored.ts',
	])
		writeFileSync(join(api, name), 'throw Error("must not import test helpers")')
	const args = [
		'tools/sync-manifest/index.mjs',
		api,
		'--out',
		output,
		'--querying',
		querying,
		'--ignore',
		'**/ignored.ts',
		'--ignore',
		'**/also-ignored.ts',
	]
	try {
		execFileSync('bun', args, { encoding: 'utf8' })
		expect(readFileSync(output, 'utf8')).toContain('"api/sync:customers"')
		execFileSync('bun', [...args, '--root', join(dir, 'apps/convex/src'), '--check'], {
			encoding: 'utf8',
		})
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('manifest import errors identify the module and environment requirement', () => {
	const dir = mkdtempSync('/tmp/sync-manifest-env-'),
		output = join(dir, 'manifest.ts')
	writeFileSync(
		join(dir, 'requires-env.ts'),
		'throw Error("Missing environment variables: APP_SECRET")',
	)
	try {
		const result = spawnSync(
			'bun',
			[
				'tools/sync-manifest/index.mjs',
				dir,
				'--out',
				output,
				'--querying',
				resolve('src/querying.ts'),
			],
			{ encoding: 'utf8' },
		)
		expect(result.status).toBe(1)
		expect(result.stderr).toContain('requires-env.ts')
		expect(result.stderr).toContain('Missing environment variables: APP_SECRET')
		expect(result.stderr).toContain('environment')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('manifest excludes fixture modules by default without explicit ignore rules', () => {
	const dir = mkdtempSync('/tmp/sync-manifest-skip-'),
		output = join(dir, 'manifest.ts')
	mkdirSync(join(dir, '__tests__'))
	for (const name of ['__tests__/helper.ts', 'a.fixture.ts', 'a.test.mts', 'a.spec.mjs'])
		writeFileSync(join(dir, name), 'import.meta.glob("./*")')
	try {
		execFileSync(
			'bun',
			[
				'tools/sync-manifest/index.mjs',
				dir,
				'--out',
				output,
				'--querying',
				resolve('src/querying.ts'),
			],
			{ encoding: 'utf8' },
		)
		expect(readFileSync(output, 'utf8')).toContain('({} as const)')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('manifest rejects a generated API reference whose function name does not match the scan', () => {
	const dir = mkdtempSync('/tmp/sync-manifest-reference-'),
		output = join(dir, 'manifest.ts')
	mkdirSync(join(dir, '_generated'))
	symlinkSync(resolve('node_modules'), join(dir, 'node_modules'))
	writeFileSync(
		join(dir, 'items.ts'),
		`export { arbitrary as list } from '${resolve('test/fixture-sync/counterexample.ts')}'`,
	)
	writeFileSync(
		join(dir, '_generated/api.ts'),
		`import {makeFunctionReference} from 'convex/server';export const api={items:{list:makeFunctionReference('wrong:list')}}`,
	)
	try {
		const result = spawnSync(
			'bun',
			[
				'tools/sync-manifest/index.mjs',
				dir,
				'--out',
				output,
				'--querying',
				resolve('src/querying.ts'),
			],
			{ encoding: 'utf8' },
		)
		expect(result.status).toBe(1)
		expect(result.stderr).toContain('items:list')
		expect(result.stderr).toContain('wrong:list')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
