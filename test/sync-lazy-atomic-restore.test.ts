// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'

// Page journals differ by SDK; array and object restore takes the same path on either SDK.
for (const [sdk, resultKind] of [
	['simple', 'array'],
	['react', 'object'],
	['simple', 'page'],
	['react', 'page'],
] as const)
	test(`${sdk} ${resultKind}: held lazy engine never emits an unpredicted restored row (all adapters)`, () => {
		const directory = mkdtempSync(resolve(tmpdir(), 'sync-lazy-atomic-'))
		try {
			// Gate only the engine continuation in a scratch copy; production has no loader hook.
			const original = readFileSync(resolve('src/sync/lazy.ts'), 'utf8')
			expect(original).toContain("loading = import('./collection')")
			const source = original
				.replace(
					"loading = import('./collection')",
					"loading = (globalThis.engineHeld(), globalThis.engineGate).then(() => import('./collection'))",
				)
				.replace(
					/(['"])(\.{1,2}\/[^'"]+)\1/g,
					(_match, quote, name) => quote + resolve('src/sync', name) + quote,
				)
				.replace(
					/from '(@tanstack\/db|convex\/server|convex\/values)'/g,
					(_match, name) => `from '${import.meta.resolve(name)}'`,
				)
			writeFileSync(resolve(directory, 'lazy.ts'), source)
			writeFileSync(
				resolve(directory, 'probe.ts'),
				`
import assert from 'node:assert/strict'
import { createKit } from './lazy.ts'
import { probeLazyAtomicRestore } from ${JSON.stringify(resolve('test/fixture-sync/lazy-atomic-restore-probe.ts'))}
await probeLazyAtomicRestore(createKit, ${JSON.stringify(sdk)}, ${JSON.stringify(resultKind)}, () => {
 let release, entered = 0
 globalThis.engineHeld = () => { entered++ }
 globalThis.engineGate = new Promise(resolve => { release = resolve })
 return () => { assert.ok(entered > 0, 'engine continuation must actually be held'); release() }
})
console.log('passed')
`,
			)
			const output = execFileSync('bun', ['--no-env-file', resolve(directory, 'probe.ts')], {
				encoding: 'utf8',
				timeout: 20_000,
			})
			expect(output.trim()).toBe('passed')
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
