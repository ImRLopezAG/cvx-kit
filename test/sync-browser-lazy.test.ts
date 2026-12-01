// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'
import { parseSync } from 'oxc-parser'
import { expect, test, vi } from 'vite-plus/test'
import { indexedDbAdapter } from '../src/sync/browser'

function staticSources(file: string, seen = new Set<string>()): Set<string> {
	if (seen.has(file)) return seen
	seen.add(file)
	const source = parseSync(file, readFileSync(file, 'utf8')).program
	for (const statement of source.body) {
		if (statement.type === 'ImportDeclaration') {
			if (statement.importKind === 'type') continue
		} else if (
			statement.type === 'ExportNamedDeclaration' ||
			statement.type === 'ExportAllDeclaration'
		) {
			if (statement.exportKind === 'type') continue
		} else continue
		const specifier = statement.source
		if (!specifier) continue
		expect(specifier.value).not.toMatch(/^@tanstack\//)
		if (specifier?.value.startsWith('.'))
			staticSources(resolve(dirname(file), specifier.value + '.ts'), seen)
	}
	return seen
}

test('browser entry static graph excludes the persistence implementation', () => {
	const sources = staticSources(resolve('src/sync/browser.ts'))
	const names = [...sources].map((file) => file.split('/').at(-1))
	for (const implementation of [
		'browser-engine.ts',
		'transactional.ts',
		'outbox-records.ts',
		'collection.ts',
	])
		expect(names).not.toContain(implementation)
})

test('browser declaration opens storage before the returned promise is consumed', async () => {
	vi.stubGlobal('window', {})
	const factory = new IDBFactory()
	const open = vi.spyOn(factory, 'open')
	const adapter = indexedDbAdapter({ indexedDB: factory, name: crypto.randomUUID() })
	try {
		await expect.poll(() => open.mock.calls.length).toBe(1)
		expect(Object.prototype.toString.call(adapter)).toBe('[object Promise]')
		const [driver, reused] = await Promise.all([
			Promise.resolve(adapter),
			adapter.finally(() => {}),
		])
		expect(reused).toBe(driver)
		expect(open).toHaveBeenCalledTimes(1)
		await driver.write('s', 'k', 'ready')
		expect(await driver.read('s', 'k')).toBe('ready')
	} finally {
		vi.unstubAllGlobals()
		await (await adapter).close()
	}
})

test('server declaration stays idle and explicit consumption reports the same unsupported error', async () => {
	const adapter = indexedDbAdapter()
	await new Promise((resolve) => setTimeout(resolve, 10))
	await expect(adapter).rejects.toMatchObject({
		name: 'PersistenceUnavailableError',
		reason: 'unsupported',
		message: 'IndexedDB is unavailable',
	})
})

test('early browser open failure stays observed until the caller consumes it', async () => {
	vi.stubGlobal('window', {})
	const factory = new IDBFactory()
	vi.spyOn(factory, 'open').mockImplementation(() => {
		throw new Error('host denied storage')
	})
	const adapter = indexedDbAdapter({ indexedDB: factory })
	try {
		await new Promise((resolve) => setTimeout(resolve, 20))
		await expect(adapter).rejects.toMatchObject({
			reason: 'unavailable',
			cause: { message: 'host denied storage' },
		})
	} finally {
		vi.unstubAllGlobals()
	}
})

test('a failed implementation import is observed early and still rejects on consumption', () => {
	const directory = mkdtempSync(resolve(tmpdir(), 'sync-browser-import-'))
	try {
		// Copy the real entry without its implementation to reproduce a missing lazy chunk.
		const source = stripTypeScriptTypes(readFileSync(resolve('src/sync/browser.ts'), 'utf8'))
			// The independent synchronous exports are irrelevant to the lazy import failure.
			.replace(/^export \{[^\n]+\} from [^\n]+$/gm, '')
		writeFileSync(resolve(directory, 'browser.mjs'), source)
		const output = execFileSync(
			process.execPath,
			[
				'--input-type=module',
				'--eval',
				`
			import assert from 'node:assert/strict';
			globalThis.window = {};
			const { indexedDbAdapter } = await import(${JSON.stringify(pathToFileURL(resolve(directory, 'browser.mjs')).href)});
			const adapter = indexedDbAdapter();
			await new Promise(resolve => setTimeout(resolve, 30));
			await assert.rejects(Promise.resolve(adapter), { code: 'ERR_MODULE_NOT_FOUND' });
			console.log('import rejection observed');
		`,
			],
			{ encoding: 'utf8' },
		)
		expect(output.trim()).toBe('import rejection observed')
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})
