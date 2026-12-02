// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, openedScopeRegistry, ScopeRetiredError } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('initial:rows')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	for (const reuseRegistry of [false, true])
		for (const target of ['s', 'c'])
			test.each(storageKinds)(
				`${sdk} %s ${reuseRegistry ? 'same' : 'new'} registry retired initial scope opens confirmed ${target}`,
				async (kind) => {
					const fixture = await testStorage(kind)
					const earlier = openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
					await earlier.register('s')
					await earlier.purgeOtherScopes({ keep: 'other' })
					if (!reuseRegistry) earlier.close()
					const registry = reuseRegistry
						? earlier
						: openedScopeRegistry({ adapter: fixture.store, deployment: 'test' })
					const net = nativeClient(sdk)
					const before = vi.fn(async (scope: string, { confirmed }: { confirmed: boolean }) => {
						if (confirmed) {
							await registry.purgeOtherScopes({ keep: scope })
							await registry.activate(scope)
						}
					})
					const kit = createKit({
						client: net.client,
						scope: 's',
						adapter: registry.adapter,
						beforeScope: before,
					})
					const rows = kit.collection({ id: 'rows', query })
					const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
					const dependent = derived.subscribeChanges(() => {})
					let stopConfirmation: (() => void) | undefined
					let opened = false
					try {
						rows.startSyncImmediate()
						await tick()
						await tick()
						expect(rows.size).toBe(0)
						expect(derived.toArray).toEqual([])
						{
							// The durable check discovers retirement even in a fresh registry. Keep it terminal;
							// host auth confirmation and activation authorize a new lifetime.
							await expect(kit.setScope('s')).rejects.toBeInstanceOf(ScopeRetiredError)
							stopConfirmation =
								'watchQuery' in net.client
									? net.client.watchQuery(query, {}).onUpdate(() => {})
									: net.client.onUpdate(query, {}, () => {})
						}
						net.open()
						opened = true
						await tick()
						await tick()
						net.client.setAuth(
							async () => 'token',
							() => {},
						)
						await tick()
						await tick()
						net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'new' }])
						await tick()
						await tick()
						await kit.setScope(target)
						await expect.poll(() => rows.toArray.map((r) => r._id)).toEqual(['new'])
						await expect.poll(() => derived.toArray.map((r) => r._id)).toEqual(['new'])
						await expect.poll(() => before.mock.calls).toContainEqual([target, { confirmed: true }])
						await kit.setScope(target)
						expect(rows.utils.getState().status).toBe('live')
					} finally {
						if (!opened) net.open()
						stopConfirmation?.()
						dependent.unsubscribe()
						await derived.cleanup()
						await kit.close().catch(() => {})
						await net.client.close()
						registry.close()
						await fixture.cleanup()
					}
				},
			)
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} fresh preparation repeats confirmed and rejection retains current native rows`, async () => {
		const fixture = await testStorage('memory'),
			net = nativeClient(sdk)
		const before = vi.fn((_scope: string, { confirmed }: { confirmed: boolean }) => {
			if (confirmed) throw new Error('cleanup failed')
		})
		const kit = createKit({
			client: net.client,
			scope: 's',
			adapter: fixture.store,
			beforeScope: before,
		})
		const rows = kit.collection({ id: 'rows', query })
		try {
			rows.startSyncImmediate()
			await tick()
			await tick()
			expect(before).toHaveBeenCalledWith('s', { confirmed: false })
			net.open()
			await tick()
			await tick()
			net.client.setAuth(
				async () => 'initial-token',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
			await expect.poll(() => before.mock.calls.length).toBe(2)
			expect(before).toHaveBeenLastCalledWith('s', { confirmed: true })
			expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
			expect(rows.utils.getState().status).toBe('live')
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			expect(net.mutations()).toHaveLength(0)
		} finally {
			await kit.close().catch(() => {})
			await net.client.close()
			await fixture.cleanup()
		}
	})
