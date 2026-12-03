// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { testStorage, storageKinds } from './fixture-sync/stores'

test.each(storageKinds)(
	'%s atomically fences every bound durable operation after reactivation',
	async (kind) => {
		const fixture = await testStorage(kind)
		const raw = fixture.store
		try {
			await raw.scopeRegistry!.transition('a', 'activate')
			const epoch = await raw.scopeRegistry!.epoch('a')
			const bound = raw.withScopeEpoch!('a', epoch)
			await raw.scopeRegistry!.transition('a', 'retire')
			await raw.scopeRegistry!.transition('a', 'activate')
			await raw.write('a', 'fresh', 'new')
			await raw.mark('a', 'fresh-marker')
			const receipt = await raw.markerVersions!('a')
			for (const operation of [
				() => bound.write('a', 'stale', 'old'),
				() => bound.remove('a', 'fresh'),
				() => bound.purge('a'),
				() => bound.read('a', 'fresh', { now: Date.now(), ttlMs: 0 }),
				() => bound.mark('a', 'stale-marker'),
				() => bound.unmark('a', 'fresh-marker', receipt[0]!.generation),
				() =>
					bound.outbox!('a', (state) => {
						state.held = true
					}),
			])
				await expect(operation()).rejects.toThrow('retired')
			expect(await raw.read('a', 'fresh')).toBe('new')
			expect(await raw.read('a', 'stale')).toBeUndefined()
			expect(await raw.pending('a')).toEqual(['fresh-marker'])
			expect(await raw.outbox!('a', (state) => state.held)).toBe(false)
		} finally {
			await fixture.cleanup()
		}
	},
)
