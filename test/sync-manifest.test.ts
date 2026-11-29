// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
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
