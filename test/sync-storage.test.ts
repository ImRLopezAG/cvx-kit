// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { createMemoryPersistence, checkPersistence } from '../src/sync'
import { createNodeSQLitePersistence } from '../src/sync/node'

test('memory driver satisfies the snapshot contract', async () => {
	await checkPersistence(createMemoryPersistence())
})
test('Node SQLite satisfies the same contract and survives reopening', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'cvx-sync-'))
	try {
		const path = join(directory, 'cache.sqlite')
		const first = createNodeSQLitePersistence(path)
		await checkPersistence(first)
		const envelope = JSON.stringify({
			page: [{ _id: 'a' }],
			continueCursor: 'opaque',
			isDone: false,
			splitCursor: 'split',
			pageStatus: 'SplitRequired',
		})
		await first.write('A', 'first', envelope)
		await first.close()
		const second = createNodeSQLitePersistence(path)
		expect(await second.read('A', 'first')).toBe(envelope)
		expect(await second.read('B', 'first')).toBeUndefined()
		await second.close()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test('driver conformance exposes deletion failures', async () => {
	const locked = new Error('disk locked')
	await expect(
		checkPersistence({
			...createMemoryPersistence(),
			async remove() {
				throw locked
			},
		}),
	).rejects.toBe(locked)
})

test('driver conformance rejects a driver that silently rewrites malformed snapshot bytes', async () => {
	const memory = createMemoryPersistence()
	await expect(
		checkPersistence({
			...memory,
			async write(scope, key, snapshot) {
				await memory.write(scope, key, snapshot === '42' ? '{}' : snapshot)
			},
		}),
	).rejects.toThrow('Persistence contract failed')
})
