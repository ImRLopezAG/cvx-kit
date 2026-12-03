// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { getFunctionName, makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, type KitClient } from '../src/sync'
import type { DeliveryWrite } from '../src/sync/delivery'

type Row = { _id: string; name: string }
const query = makeFunctionReference<'query', {}, Row[]>('customOrder:rows')
const rename = makeFunctionReference<'mutation', { name: string }, null>('customOrder:rename')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 20; i++) await tick()
}

for (const arrival of ['before-discard', 'during-discard-notification', 'after-discard'] as const)
	test(`custom client: newer live publication remains ready when prediction is discarded (${arrival})`, async () => {
		const raw = memoryAdapter()
		const storageKey = (id: string) =>
			JSON.stringify([1, 'A', 'collection', 'customOrder:rows', id, null, '', '{}', true])
		await raw.write('A', storageKey('primary'), JSON.stringify([{ _id: 'one', name: 'saved' }]))
		await raw.write('A', storageKey('other'), JSON.stringify([{ _id: 'one', name: 'other' }]))
		await raw.outbox!('A', (state) => {
			state.held = true
			const entry: DeliveryWrite = {
				id: 'queued',
				name: 'customOrder:rename',
				args: '{"name":"predicted"}',
				fingerprint: 'primary\nrename\ncustomOrder:rename',
				collectionId: 'primary',
				targets: ['primary', 'other'],
				delivery: 'queued',
				createdAt: Date.now(),
				clientKey: 'sync:local:queued',
			}
			state.entries.push(entry)
		})
		let releaseOther!: () => void
		const heldOther = new Promise<void>((resolve) => {
			releaseOther = resolve
		})
		let otherRead = false
		const adapter = {
			...raw,
			read: async (scope: string, key: string) => {
				if (key === storageKey('other')) {
					otherRead = true
					await heldOther
				}
				return raw.read(scope, key)
			},
		}
		const callbacks: ((value: Row[]) => void)[] = []
		// SAFETY: this fixture dispatches only its declared row query and null-result mutation.
		const client: KitClient = {
			onUpdate(ref, _args, receive) {
				expect(getFunctionName(ref)).toBe('customOrder:rows')
				callbacks.push(receive)
				return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
			},
			connectionState: () => ({ isWebSocketConnected: true }),
			mutation: (async () => null) as NonNullable<KitClient['mutation']>,
		}
		const kit = createKit({ client, adapter, scope: 'A' })
		const other = kit.collection({ id: 'other', query })
		const primary = kit.collection({
			id: 'primary',
			query,
			mutations: {
				rename: {
					mutation: rename,
					optimistic: (args, tx) => {
						tx.update('one', (row) => {
							row.name = args.name
						})
						tx.in(other).update('one', (row) => {
							row.name = args.name
						})
					},
				},
			},
		})
		const off = primary.subscribeChanges(() => {})
		const otherOff = other.subscribeChanges(() => {})
		let armed = false,
			arrived = false
		const live = () => {
			arrived = true
			callbacks[0]!([{ _id: 'one', name: 'new-live' }])
		}
		const stopWrites = primary.utils.subscribeWrites(() => {
			if (
				armed &&
				!arrived &&
				primary.utils.getWriteState().pendingCount === 0 &&
				arrival === 'during-discard-notification'
			)
				live()
		})
		try {
			void primary.preload().catch(() => {})
			void other.preload().catch(() => {})
			await expect.poll(() => otherRead).toBe(true)
			await expect.poll(() => primary.toArray[0]?.name).toBe('saved')
			await expect.poll(() => primary.utils.getWriteState().pendingCount).toBe(1)
			await settle()
			expect(primary.utils.getState().status).toBe('loading')
			armed = true
			if (arrival === 'before-discard') live()
			await primary.utils.discardWrite('queued')
			if (arrival === 'after-discard') live()
			await settle()
			expect(arrived).toBe(true)
			expect(primary.toArray.map((row) => row.name)).toEqual(['new-live'])
			expect(primary.utils.getState().status).toBe('live')
			// Release the unrelated source only after primary's latest publication is ready.
			releaseOther()
			await primary.preload()
			// A publication started before discard can retain that preparation rejection.
			// The ordering regression concerns the newer publication that sees an empty queue.
			if (arrival !== 'before-discard') await primary.utils.awaitSync()
		} finally {
			releaseOther()
			stopWrites()
			off.unsubscribe()
			otherOff.unsubscribe()
			await kit.close()
		}
	})
