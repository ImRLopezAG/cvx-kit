// @vitest-environment node
import { beforeAll, afterAll, expect, test } from 'vite-plus/test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { nodeAdapter } from '../src/sync/node'
import { sqliteAdapter } from '../src/sync/sqlite'
import type { SyncPersistence } from '../src/sync/persistence'
import { sqliteShim } from './fixture-sync/sqlite-shim'

let archive: string
let legacy: { nodeAdapter: typeof nodeAdapter; sqliteAdapter: typeof sqliteAdapter }
beforeAll(async () => {
	archive = mkdtempSync(join(tmpdir(), 'sync-sql-rc21-'))
	execFileSync('tar', ['-x', '-C', archive], {
		input: execFileSync('git', ['archive', '3812793d', 'src'], { maxBuffer: 16 * 1024 * 1024 }),
	})
	const outfile = join(archive, 'legacy.mjs')
	await build({
		stdin: {
			contents: `export {nodeAdapter} from './src/sync/node'; export {sqliteAdapter} from './src/sync/sqlite'`,
			resolveDir: archive,
		},
		outfile,
		bundle: true,
		format: 'esm',
		platform: 'node',
		nodePaths: [join(process.cwd(), 'node_modules')],
	})
	legacy = await import(/* @vite-ignore */ pathToFileURL(outfile).href)
})
afterAll(() => rmSync(archive, { recursive: true, force: true }))

for (const kind of ['node', 'sqlite'] as const)
	test(`${kind}: actual rc21 cannot consume or mutate upgraded SQL; pending commands survive`, async () => {
		const path = join(archive, kind + '.db')
		const handles: ReturnType<typeof sqliteShim>[] = []
		const adapters: SyncPersistence[] = []
		async function open(old: boolean) {
			const code = old ? legacy : { nodeAdapter, sqliteAdapter }
			const handle = kind === 'sqlite' ? sqliteShim(path) : undefined
			if (handle) handles.push(handle)
			const adapter = kind === 'node' ? code.nodeAdapter(path) : await code.sqliteAdapter(handle!)
			adapters.push(adapter)
			return adapter
		}
		try {
			const old = await open(true)
			const pending = { id: 'legacy', name: 'write', args: '{}', fingerprint: 'v1', createdAt: 1 }
			await old.outbox!('A', (state) => {
				state.entries.push(pending)
				state.held = true
			})
			const fresh = await open(false)
			expect(
				await fresh.outbox!('A', (state) => ({ entries: state.entries, held: state.held })),
			).toEqual({ entries: [pending], held: true })
			await fresh.outbox!('A', (state) => {
				state.entries.push({ ...pending, id: 'new', issuedBy: 'new-owner' })
				state.entries.push({
					...pending,
					id: 'reply',
					issuedBy: 'departed-owner',
					settled: { at: 2, result: '{"real":"success"}' },
				})
			})
			const before = await fresh.outbox!('A', (state) => state)
			let consumed = false
			await expect(
				old.outbox!('A', (state) => {
					consumed = true
					state.entries.length = 0
				}),
			).rejects.toThrow()
			expect(consumed).toBe(false)
			await expect(old.scopeRegistry!.transition('A', 'retire')).rejects.toThrow()
			await expect(open(true)).rejects.toThrow()
			const raw = new DatabaseSync(path)
			try {
				for (const table of ['cvx_sync_writes', 'cvx_sync_queue_meta'])
					expect(() => raw.exec(`DELETE FROM ${table}`)).toThrow()
			} finally {
				raw.close()
			}
			expect(await fresh.outbox!('A', (state) => state)).toEqual(before)
			const reopened = await open(false)
			expect(await reopened.outbox!('A', (state) => state)).toEqual(before)
			// Normal new-version mutation and scope cleanup still work after migration.
			await reopened.outbox!('A', (state) => {
				state.entries.shift()
			})
			expect(
				await fresh.outbox!('A', (state) => state.entries.map((e) => e.id), { head: true }),
			).toEqual(['new'])
			await reopened.scopeRegistry!.transition('A', 'retire')
			expect(await fresh.outbox!('A', (state) => state.entries)).toEqual([])
			const malformed = new DatabaseSync(path)
			try {
				malformed.exec("UPDATE cvx_sync_protocol SET version='invalid' WHERE id=1")
				await expect(fresh.outbox!('A', () => {})).rejects.toMatchObject({ reason: 'unsupported' })
				malformed.exec('DELETE FROM cvx_sync_protocol WHERE id=1')
				await expect(fresh.outbox!('A', () => {})).rejects.toMatchObject({ reason: 'unsupported' })
			} finally {
				malformed.close()
			}
		} finally {
			for (const adapter of adapters)
				// SAFETY: Node adapters own close; SQLite adapters leave closing to the host handles below.
				await (adapter as SyncPersistence & { close?: () => Promise<void> }).close?.()
			for (const handle of handles) await handle.closeAsync()
		}
	})
