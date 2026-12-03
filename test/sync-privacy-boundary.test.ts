// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { protocolFixture } from './fixture-sync/protocol-fixture'
import { retainedStore } from '../src/sync/retention'
import { checkPersistence } from '../src/sync/persistence'

for (const kind of ['browser', 'node', 'expo'] as const)
	for (const operation of ['purge', 'recovery', 'conformance'] as const)
		test(`${kind}: ordinary ${operation} cannot erase unrelated data under a newer protocol`, async () => {
			const f = await protocolFixture(kind)
			const a = f.adapter
			try {
				await a.write('B', 'private', 'saved-B')
				await a.outbox!('B', (s) => {
					s.entries.push({
						id: 'unsent',
						name: 'x:write',
						args: '{"private":true}',
						fingerprint: 'f',
						createdAt: 1,
					})
				})
				await a.mark('A', null)
				let work: Promise<unknown>
				if (operation === 'recovery') {
					const wrapper = {
						...a,
						async pending(scope: string) {
							const result = await a.pending(scope)
							await f.marker(999)
							return result
						},
					}
					work = retainedStore(wrapper, 'A', {}, Date.now, () => {}).read('anything')
				} else {
					await f.marker(999)
					work = operation === 'purge' ? a.purge('A') : checkPersistence(a)
				}
				await expect(work).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
				await f.marker(1)
				expect(await a.read('B', 'private')).toBe('saved-B')
				expect(await a.outbox!('B', (s) => s.entries)).toMatchObject([
					{ id: 'unsent', args: '{"private":true}' },
				])
			} finally {
				await f.close()
			}
		})
