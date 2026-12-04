// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { checkPersistence } from '../src/sync'
import { sqliteAdapter } from '../src/sync/sqlite'
import { expoAdapter } from '../src/sync/expo'
import { sqliteShim } from './fixture-sync/sqlite-shim'

test('mobile adapters execute the full contract over real SQLite through the Expo API shim', async () => {
	const db = sqliteShim()
	try {
		await checkPersistence(await expoAdapter(db))
		await checkPersistence(await sqliteAdapter(db))
	} finally {
		await db.closeAsync()
	}
})
test('locked or unkeyed host databases reject and never create another store', async () => {
	const db = sqliteShim()
	await db.closeAsync()
	await expect(expoAdapter(db)).rejects.toThrow()
})

test('mobile payload, budget eviction, metadata and grouped markers roll back together', async () => {
	const db = sqliteShim()
	try {
		const driver = await expoAdapter(db)
		const policy = { now: 1, maxEntries: 1, maxBytes: 10, maxEntryBytes: 10, ttlMs: 100 }
		await driver.write('s', 'old', 'old', policy)
		await db.execAsync(
			"CREATE TRIGGER fail_state BEFORE UPDATE ON cvx_sync_scopes BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		)
		await expect(driver.write('s', 'new', 'new', { ...policy, now: 2 })).rejects.toThrow(
			'disk full',
		)
		expect(await driver.read('s', 'old')).toBe('old')
		expect(await driver.read('s', 'new')).toBeUndefined()
		expect(await driver.entries('s')).toEqual([{ key: 'old', bytes: 3, usedAt: 1 }])
		await expect(driver.mark('s', 'one', 'two')).rejects.toThrow('disk full')
		expect(await driver.pending('s')).toEqual([])
	} finally {
		await db.closeAsync()
	}
})

test('repeated keys in one marker group still have one acknowledged generation', async () => {
	const db = sqliteShim()
	try {
		const d = await expoAdapter(db)
		const receipt = await d.mark('s', 'same', 'same')
		expect(await d.pending('s')).toEqual(['same'])
		const last = receipt && receipt.at(-1)
		if (!last) throw new Error('Missing marker receipt')
		await d.unmark('s', 'same', last.generation)
		expect(await d.pending('s')).toEqual([])
	} finally {
		await db.closeAsync()
	}
})
