// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { api, schema } from './fixture-sync/functions'
import { transport } from './fixture-sync/transport'
import { createMemoryPersistence, createSync } from '../src/sync'

test('successful scope purge acknowledges earlier identity markers without retrying failed single deletes', async () => {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
	})
	const base = createMemoryPersistence()
	await base.mark('A', 'old-refusal')
	await base.write('B', 'keep', 'other scope')
	const persistence = {
		...base,
		async remove() {
			throw new Error('single delete unavailable')
		},
	}
	const sync = createSync({ client: transport(db).client, scope: 'A', persistence })
	await expect(sync.close()).rejects.toThrow('single delete unavailable')
	await sync.purge()
	expect(await base.pending('A')).toEqual([])
	await expect(sync.retryInvalidations()).resolves.toBeUndefined()
	expect(await base.read('B', 'keep')).toBe('other scope')
})

test('reopening prioritizes a pending scope purge over a failing identity delete', async () => {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
	})
	const base = createMemoryPersistence()
	await base.mark('A', 'old-refusal', null)
	const persistence = {
		...base,
		async remove() {
			throw new Error('single delete unavailable')
		},
	}
	const sync = createSync({ client: transport(db).client, scope: 'A', persistence })
	await expect(sync.close()).resolves.toBeUndefined()
	expect(await base.pending('A')).toEqual([])
})
