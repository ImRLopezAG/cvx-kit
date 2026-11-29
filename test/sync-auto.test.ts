// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createPersistence as nodePersistence } from '../src/sync/auto-node'
import { createPersistence as browserPersistence } from '../src/sync/auto-browser'
import { createPersistence as nativePersistence } from '../src/sync/auto-native'
import { createPersistence as unsupportedPersistence } from '../src/sync/auto-default'
import { checkPersistenceReport, createMemoryPersistence } from '../src/sync'
import { sqliteShim } from './fixture-sync/sqlite-shim'

test('auto selection reports the backend and requires explicit memory fallback', async () => {
	const node = await nodePersistence({ path: ':memory:' })
	expect(node.backend).toBe('node-sqlite')
	await node.close?.()
	await expect(browserPersistence()).rejects.toMatchObject({ reason: 'unsupported' })
	const fallback = await browserPersistence({ fallback: 'memory' })
	expect(fallback.backend).toBe('memory')
	expect(fallback.unavailable?.reason).toBe('unsupported')
	await expect(unsupportedPersistence()).rejects.toMatchObject({ reason: 'unsupported' })
	const db = sqliteShim()
	try {
		expect((await nativePersistence({ database: db })).backend).toBe('sqlite')
	} finally {
		await db.closeAsync()
	}
})
test('device self-check returns structured success, failure and bounded timeout', async () => {
	expect((await checkPersistenceReport(createMemoryPersistence())).status).toBe('passed')
	const driver = createMemoryPersistence()
	expect(
		await checkPersistenceReport({
			...driver,
			async read() {
				throw new Error('locked')
			},
		}),
	).toMatchObject({ ok: false, status: 'failed', error: { message: 'locked' } })
	expect(
		await checkPersistenceReport(
			{ ...driver, read: () => new Promise(() => {}) },
			{ timeoutMs: 10 },
		),
	).toMatchObject({ ok: false, status: 'timeout' })
})

test('an already opened host handle must never fall back when locked or unkeyed', async () => {
	const db = sqliteShim()
	await db.closeAsync()
	await expect(nativePersistence({ database: db, fallback: 'memory' })).rejects.toMatchObject({
		reason: 'unavailable',
	})
})

for (const [condition, create] of Object.entries({
	node: nodePersistence,
	browser: browserPersistence,
	default: unsupportedPersistence,
	native: nativePersistence,
}))
	test(`${condition} never substitutes another store for a supplied locked handle`, async () => {
		const database = {
			async execAsync() {
				throw new Error('locked')
			},
			async runAsync() {},
			async getFirstAsync<T>(): Promise<T | null> {
				return null
			},
			async withExclusiveTransactionAsync() {
				throw new Error('locked')
			},
		}
		await expect(create({ database, path: ':memory:', fallback: 'memory' })).rejects.toMatchObject({
			reason: condition === 'native' ? 'unavailable' : 'unsupported',
		})
	})
