// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { storageKinds } from './fixture-sync/stores'

for (const sdk of ['simple', 'react'] as const)
	for (const resultKind of ['array', 'object', 'page'] as const)
		for (const producerReady of [false, true])
			for (const kind of storageKinds)
				for (const terminal of kind === 'memory' && !producerReady
					? (['ack', 'reject', 'discard', undefined] as const)
					: [undefined])
					test(`${sdk} ${resultKind} ${kind} producerReady=${producerReady} terminal=${terminal}: held lazy cross-target restoration is atomic`, () => {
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
import { probeLazyCrossRestore } from ${JSON.stringify(resolve('test/fixture-sync/lazy-cross-atomic-restore-probe.ts'))}
await probeLazyCrossRestore(createKit, ${JSON.stringify(sdk)}, ${JSON.stringify(resultKind)}, ${JSON.stringify(producerReady)}, ${JSON.stringify(kind)}, () => {
 let release, entered = 0
 globalThis.engineHeld = () => { entered++ }
 globalThis.engineGate = new Promise(resolve => { release = resolve })
 return () => { assert.ok(entered > 0, 'engine continuation must actually be held'); release() }
}, ${JSON.stringify(terminal)})
console.log('passed')
`,
							)
							const output = execFileSync(
								'bun',
								['--no-env-file', resolve(directory, 'probe.ts')],
								{
									encoding: 'utf8',
									timeout: 20_000,
								},
							)
							expect(output.trim()).toBe('passed')
						} finally {
							rmSync(directory, { recursive: true, force: true })
						}
					})
