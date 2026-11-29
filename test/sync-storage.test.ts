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
			async write(scope, key, snapshot, policy) {
				return memory.write(scope, key, snapshot === '42' ? '{}' : snapshot, policy)
			},
		}),
	).rejects.toThrow('Persistence contract failed')
})

test.each(['memory', 'sqlite'])(
	'%s retention atomically admits, expires and evicts by LRU',
	async (kind) => {
		const directory = mkdtempSync(join(tmpdir(), 'cvx-retention-'))
		const sqlite =
			kind === 'sqlite' ? createNodeSQLitePersistence(join(directory, 'cache.sqlite')) : undefined
		const driver = sqlite ?? createMemoryPersistence()
		const policy = { now: 1, maxEntries: 2, maxBytes: 6, maxEntryBytes: 4, ttlMs: 10 }
		try {
			await driver.write('A', 'a', 'aa', policy)
			await driver.write('A', 'b', 'bb', { ...policy, now: 2 })
			await driver.read('A', 'a', { now: 3, ttlMs: 10 })
			expect(await driver.write('A', 'c', 'ccc', { ...policy, now: 4 })).toEqual({
				admitted: true,
				evicted: ['b'],
			})
			expect(await driver.read('A', 'b')).toBeUndefined()
			expect((await driver.entries('A')).map((entry) => entry.key).sort()).toEqual(['a', 'c'])
			await driver.write('B', 'a', 'other')
			expect(await driver.write('A', 'a', '12345', { ...policy, now: 5 })).toEqual({
				admitted: false,
				evicted: ['a'],
			})
			expect(await driver.read('A', 'a')).toBeUndefined()
			await driver.write('A', 'd', 'dddd', { ...policy, now: 6 })
			expect(await driver.read('A', 'c')).toBeUndefined() // byte budget, below entry budget
			await driver.write('A', 'e', 'e', { ...policy, now: 17 })
			expect(await driver.read('A', 'd')).toBeUndefined() // TTL
			expect(await driver.entries('A')).toEqual([{ key: 'e', bytes: 1, usedAt: 17 }])
			expect(await driver.read('B', 'a')).toBe('other')
			await driver.mark('A', 'e')
			expect(await driver.pending('A')).toEqual(['e'])
			expect(await driver.write('A', 'e', 'new', policy)).toEqual({ admitted: false, evicted: [] })
			await driver.remove('A', 'e')
			expect(await driver.entries('A')).toEqual([])
			await driver.unmark('A', 'e')
			expect(await driver.pending('A')).toEqual([])
		} finally {
			await sqlite?.close()
			rmSync(directory, { recursive: true, force: true })
		}
	},
)

test('SQLite rolls back eviction payload and metadata if replacement fails', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'cvx-atomic-'))
	try {
		const path = join(directory, 'cache.sqlite')
		const driver = createNodeSQLitePersistence(path)
		await driver.write('A', 'old', 'old', {
			now: 1,
			maxEntries: 1,
			maxBytes: 10,
			maxEntryBytes: 10,
			ttlMs: 100,
		})
		const { DatabaseSync } = await import('node:sqlite')
		const fault = new DatabaseSync(path)
		fault.exec(
			"CREATE TRIGGER fail_insert BEFORE INSERT ON cvx_sync WHEN NEW.key = 'new' BEGIN SELECT RAISE(ABORT, 'injected full disk'); END",
		)
		await expect(
			driver.write('A', 'new', 'new', {
				now: 2,
				maxEntries: 1,
				maxBytes: 10,
				maxEntryBytes: 10,
				ttlMs: 100,
			}),
		).rejects.toThrow('injected full disk')
		expect(await driver.read('A', 'old')).toBe('old')
		expect(await driver.entries('A')).toEqual([{ key: 'old', bytes: 3, usedAt: 1 }])
		await driver.close()
		fault.close()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test.each(['memory', 'sqlite'])(
	'%s restore checks expiry and touches LRU atomically',
	async (kind) => {
		const directory = mkdtempSync(join(tmpdir(), 'cvx-restore-'))
		const sqlite =
			kind === 'sqlite' ? createNodeSQLitePersistence(join(directory, 'cache.sqlite')) : undefined
		const driver = sqlite ?? createMemoryPersistence()
		try {
			await driver.write('A', 'row', 'row', {
				now: 1,
				maxEntries: 2,
				maxBytes: 10,
				maxEntryBytes: 10,
				ttlMs: 10,
			})
			expect(await driver.read('A', 'row', { now: 5, ttlMs: 10 })).toBe('row')
			expect((await driver.entries('A'))[0]!.usedAt).toBe(5)
			expect(await driver.read('A', 'row', { now: 15, ttlMs: 10 })).toBeUndefined()
			expect(await driver.entries('A')).toEqual([])
		} finally {
			await sqlite?.close()
			rmSync(directory, { recursive: true, force: true })
		}
	},
)

test('driver conformance requires admission information for policy writes', async () => {
	const base = createMemoryPersistence()
	await expect(
		checkPersistence({
			...base,
			// @ts-expect-error Deliberately violate the driver admission contract.
			async write(...input: Parameters<typeof base.write>) {
				await base.write(...input)
			},
		}),
	).rejects.toThrow('Persistence admission contract failed')
})

test('SQLite deletion markers survive reopening and grouped marker writes roll back atomically', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'cvx-markers-'))
	try {
		const path = join(directory, 'cache.sqlite')
		const first = createNodeSQLitePersistence(path)
		await first.write('A', 'saved', 'saved')
		await first.mark('A', 'saved', null)
		await first.close()
		const second = createNodeSQLitePersistence(path)
		expect(new Set(await second.pending('A'))).toEqual(new Set(['saved', null]))
		expect(await second.read('A', 'saved', { now: Date.now(), ttlMs: 100000 })).toBeUndefined()
		await second.purge('A')
		expect(await second.entries('A')).toEqual([])
		expect(new Set(await second.pending('A'))).toEqual(new Set(['saved', null]))
		const { DatabaseSync } = await import('node:sqlite')
		const fault = new DatabaseSync(path)
		fault.exec(
			`CREATE TRIGGER fail_marker BEFORE INSERT ON cvx_sync_pending WHEN NEW.identity = '"second"' BEGIN SELECT RAISE(ABORT, 'marker fault'); END`,
		)
		await expect(second.mark('B', 'first', 'second')).rejects.toThrow('marker fault')
		expect(await second.pending('B')).toEqual([])
		await second.close()
		fault.close()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test.each(['read', 'write', 'remove', 'purge', 'entries', 'mark', 'pending', 'unmark'] as const)(
	'driver conformance exposes rejected %s operations',
	async (operation) => {
		const unavailable = new Error(operation + ' unavailable')
		await expect(
			checkPersistence({
				...createMemoryPersistence(),
				[operation]: async () => {
					throw unavailable
				},
			}),
		).rejects.toBe(unavailable)
	},
)
