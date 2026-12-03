// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { protocolFixture } from './fixture-sync/protocol-fixture'
for (const kind of ['browser', 'node', 'expo'] as const)
	for (const protocol of [999, undefined, 'future'] as const)
		test(`${kind}: every ordinary path refuses protocol ${String(protocol)} on an open adapter`, async () => {
			const f = await protocolFixture(kind),
				a = f.adapter,
				registry = a.scopeRegistry!
			try {
				await a.write('A', 'private', 'secret')
				await a.mark('A', 'kept')
				await registry.register('dep', 'A')
				const bound = a.withScopeEpoch!('A', 0)
				await f.marker(protocol)
				const paths = {
					epoch: () => registry.epoch('A'),
					advance: () => registry.advanceEpoch('A'),
					register: () => registry.register('dep', 'B'),
					list: () => registry.list('dep'),
					activate: () => registry.transition('A', 'activate'),
				}
				for (const [label, d] of [
					['raw', a],
					['bound', bound],
				] as const)
					Object.assign(paths, {
						[label + ' read']: () => d.read('A', 'private'),
						[label + ' read policy']: () => d.read('A', 'private', { now: 1, ttlMs: 1000 }),
						[label + ' write']: () => d.write('A', 'new', 'leak'),
						[label + ' remove']: () => d.remove('A', 'private'),
						[label + ' entries']: () => d.entries('A'),
						[label + ' mark']: () => d.mark('A', 'new'),
						[label + ' pending']: () => d.pending('A'),
						[label + ' markers']: () => d.markerVersions('A'),
						[label + ' unmark']: () => d.unmark('A', 'kept'),
						[label + ' conditional unmark']: () => d.unmark('A', 'kept', null),
						[label + ' outbox']: () =>
							d.outbox!('A', () => {
								throw Error('callback must never run')
							}),
					})
				for (const [path, run] of Object.entries(paths))
					await expect
						.soft(run(), path)
						.rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', reason: 'unsupported' })
				await f.marker(1)
				expect(await a.read('A', 'private')).toBe('secret')
				expect(await a.read('A', 'new')).toBeUndefined()
				expect(await a.pending('A')).toEqual(['kept'])
				expect(await registry.list('dep')).toEqual(['A'])
				expect(await registry.epoch('A')).toBe(0)
			} finally {
				await f.close()
			}
		})
