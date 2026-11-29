// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { checkPersistence } from '../src/sync'
import { createSQLitePersistence } from '../src/sync/sqlite'
import { createExpoSQLitePersistence } from '../src/sync/expo'
import { sqliteShim } from './fixture-sync/sqlite-shim'

test('mobile adapters execute the full contract over real SQLite through the Expo API shim', async () => {
	const db = sqliteShim()
	try {
		await checkPersistence(await createExpoSQLitePersistence(db))
		await checkPersistence(await createSQLitePersistence(db))
	} finally {
		await db.closeAsync()
	}
})
test('locked or unkeyed host databases reject and never create another store', async () => {
	const db = sqliteShim()
	await db.closeAsync()
	await expect(createExpoSQLitePersistence(db)).rejects.toThrow()
})

test('mobile payload, budget eviction, metadata and grouped markers roll back together', async () => {
	const db = sqliteShim()
	try {
		const driver = await createExpoSQLitePersistence(db)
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
