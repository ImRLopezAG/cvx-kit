// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createMemoryPersistence, checkPersistence } from '../src/sync'
import { ownedMarkers } from '../src/sync/ownership'
import { validInvalidation } from '../src/sync/channel'

test('an older session cannot acknowledge another session newer refusal', async () => {
	const driver = createMemoryPersistence()
	const first = ownedMarkers(driver, 'scope')
	const second = ownedMarkers(driver, 'scope')
	await Promise.all([first.pending(), second.pending()])
	await first.mark('refusal:example')
	await second.mark('refusal:example')
	await first.unmark('refusal:example')
	expect(await driver.pending('scope')).toContain('refusal:example')
	await second.unmark('refusal:example')
	expect(await driver.pending('scope')).toEqual([])
})

test('clock regression never moves LRU backwards or prolongs expired snapshots', async () => {
	const d = createMemoryPersistence()
	const p = { now: 100, maxEntries: 2, maxBytes: 100, maxEntryBytes: 100, ttlMs: 10 }
	await d.write('s', 'a', 'a', p)
	await d.read('s', 'a', { now: 95, ttlMs: 10 })
	expect((await d.entries('s'))[0]?.usedAt).toBe(100)
	await d.write('s', 'b', 'b', { ...p, now: 90 })
	expect((await d.entries('s')).find((e) => e.key === 'b')?.usedAt).toBe(100)
	expect(await d.read('s', 'a', { now: 110, ttlMs: 10 })).toBeUndefined()
})

test('channel input validates scope, kind, origin and identities before delivery', () => {
	const good = {
		scope: 's',
		identity: 'refusal:' + JSON.stringify(['s', 'tasks:list', {}]),
		kind: 'invalidate',
		origin: 'peer',
	}
	expect(validInvalidation(good, 's')).toBe(true)
	for (const input of [
		null,
		{},
		{ ...good, scope: 'other' },
		{ ...good, kind: 'grant' },
		{ ...good, origin: 5 },
		{ ...good, identity: {} },
		{ ...good, kind: new String('invalidate') },
		{ ...good, identity: 'refusal:' + JSON.stringify(['other', 'tasks:list', {}]) },
		{ ...good, identity: 'refusal:malformed' },
		{ ...good, identity: null, kind: 'evict' },
	])
		expect(validInvalidation(input, 's')).toBe(false)
})

test('conformance checks the memory ownership and regression contract', async () => {
	await checkPersistence(createMemoryPersistence())
})

test('marker generation loading recovers after a transient driver failure', async () => {
	const base = createMemoryPersistence()
	let failing = true
	const owned = ownedMarkers(
		{
			...base,
			async markerVersions(scope) {
				if (failing) throw new Error('locked')
				return base.markerVersions!(scope)
			},
		},
		's',
	)
	await expect(owned.pending()).rejects.toThrow('locked')
	failing = false
	await expect(owned.pending()).resolves.toEqual([])
})
