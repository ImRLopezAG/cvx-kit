// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { protocolFixture } from './fixture-sync/protocol-fixture'
import { createKit, type KitClient } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'

// A peer's scope invalidation is not a host privacy call: under a storage protocol this code
// does not understand it must refuse and leave every other scope's data on the device.
for (const kind of ['browser', 'node', 'expo'] as const)
	test(`${kind}: a peer invalidation cannot erase the store under a newer protocol`, async () => {
		const f = await protocolFixture(kind),
			a = f.adapter,
			channel = createMemoryInvalidationChannel()
		let erasures = 0
		const kit = createKit({
			scope: 'A',
			channel,
			adapter: {
				...a,
				eraseIncompatibleStorage: async () => {
					erasures++
					return a.eraseIncompatibleStorage!()
				},
			},
			// SAFETY: this idle fixture exercises cleanup only, never a native query/mutation.
			client: {
				onUpdate() {
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [] })
				},
				mutation: async () => null,
			} as KitClient,
		})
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
			// Make sure the scope session is listening before the peer speaks.
			await kit.purge()
			await f.marker(999)
			channel.publish({ scope: 'A', origin: 'other-tab', kind: 'invalidate', identity: null })
			await new Promise((r) => setTimeout(r, 200))
			expect(erasures).toBe(0)
			await f.marker(1)
			expect(await a.read('B', 'private')).toBe('saved-B')
			expect(await a.outbox!('B', (s) => s.entries)).toMatchObject([
				{ id: 'unsent', args: '{"private":true}' },
			])
		} finally {
			await kit.close().catch(() => {})
			await f.close()
		}
	})
