// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test } from 'vite-plus/test'
import type { storageKinds } from './fixture-sync/stores'

type Case = [
	sdk: 'simple' | 'react',
	resultKind: 'array' | 'object' | 'page',
	producerReady: boolean,
	kind: (typeof storageKinds)[number],
	terminal?: 'ack' | 'reject' | 'discard',
]
// One case per distinct path: every result kind and producer state (pages on both SDKs, whose
// journals differ), each durable adapter once, and each peer terminal once.
// sync-lazy-atomic-restore runs the held restore on every adapter and both SDKs.
const cases: Case[] = [
	['simple', 'array', false, 'memory'],
	['simple', 'array', true, 'memory'],
	['react', 'object', false, 'memory'],
	['react', 'object', true, 'memory'],
	['simple', 'page', false, 'memory'],
	['simple', 'page', true, 'memory'],
	['react', 'page', false, 'memory'],
	['react', 'page', true, 'memory'],
	['simple', 'array', false, 'node'],
	['simple', 'array', false, 'indexeddb'],
	['simple', 'array', false, 'expo'],
	['simple', 'array', false, 'memory', 'ack'],
	['simple', 'array', false, 'memory', 'reject'],
	['simple', 'array', false, 'memory', 'discard'],
]
for (const [sdk, resultKind, producerReady, kind, terminal] of cases)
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
			const output = execFileSync('bun', ['--no-env-file', resolve(directory, 'probe.ts')], {
				encoding: 'utf8',
				timeout: 20_000,
			})
			expect(output.trim()).toBe('passed')
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
