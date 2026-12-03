// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, openedScopeRegistry, ScopeRetiredError } from '../src/sync'
import { canPublish, clientBoundary } from '../src/sync/client'
import { nativeClient } from './fixture-sync/native-client'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('initial:rows')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} epoch retirement after native confirmation still activates the initial scope`, async () => {
		const fixture = await testStorage('memory'),
			net = nativeClient(sdk)
		let rejectEpoch!: (cause: Error) => void
		const epoch = new Promise<number>((_resolve, reject) => {
			rejectEpoch = reject
		})
		let activated = false
		const before = vi.fn((_scope: string, { confirmed }: { confirmed: boolean }) => {
			if (confirmed) activated = true
		})
		const kit = createKit({
			client: net.client,
			scope: 's',
			adapter: { ...fixture.store, scopeEpoch: () => (activated ? Promise.resolve(0) : epoch) },
			beforeScope: before,
		})
		const rows = kit.collection({ id: 'rows', query })
		const subscription = rows.subscribeChanges(() => {})
		try {
			rows.startSyncImmediate()
			await tick()
			await tick()
			expect(before).toHaveBeenCalledWith('s', { confirmed: false })
			net.open()
			net.client.setAuth(
				async () => 'e30.eyJpYXQiOjEsImV4cCI6OTk5OTk5OTk5OX0=.signature',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'new' }])
			// ConvexClient batches subscription callbacks in a timer task.
			await new Promise((resolve) => setTimeout(resolve, 10))
			// The server has confirmed identity and rows; storage has not granted this lifetime.
			expect(canPublish(clientBoundary(net.client))).toBe(true)
			expect(activated).toBe(false)
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			rejectEpoch(new ScopeRetiredError())
			await expect
				.poll(() => before.mock.calls, { timeout: 1000 })
				.toContainEqual(['s', { confirmed: true }])
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['new'])
			expect(rows.utils.getState().status).toBe('live')
			expect(net.mutations()).toHaveLength(0)
		} finally {
			subscription.unsubscribe()
			await kit.close().catch(() => {})
			await net.client.close()
			await fixture.cleanup()
		}
	})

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
					let opened = false
					try {
						rows.startSyncImmediate()
						await tick()
						await tick()
						expect(rows.size).toBe(0)
						expect(derived.toArray).toEqual([])
						// An initially retired preview stays hidden but retains its own confirmation watch.
						await expect(kit.setScope('s')).resolves.toBeUndefined()
						expect(rows.utils.getWriteState().canDeliver).toBe(false)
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
						await expect.poll(() => before.mock.calls).toContainEqual(['s', { confirmed: true }])
						if (target !== 's') await kit.setScope(target)
						await expect.poll(() => rows.toArray.map((r) => r._id)).toEqual(['new'])
						await expect.poll(() => derived.toArray.map((r) => r._id)).toEqual(['new'])
						await expect.poll(() => before.mock.calls).toContainEqual([target, { confirmed: true }])
						await kit.setScope(target)
						expect(rows.utils.getState().status).toBe('live')
					} finally {
						if (!opened) net.open()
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
	test(`${sdk} fresh preparation repeats confirmed and rejection clears current native rows`, async () => {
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
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).not.toBe('live')
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			expect(net.mutations()).toHaveLength(0)
		} finally {
			await kit.close().catch(() => {})
			await net.client.close()
			await fixture.cleanup()
		}
	})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} automatically confirmed retired open without activation reports exactly once`, async () => {
		const fixture = await testStorage('memory'),
			net = nativeClient(sdk)
		const registry = openedScopeRegistry({ adapter: fixture.store, deployment: 'automatic' })
		await registry.register('s')
		await registry.purgeOtherScopes({ keep: 'other' })
		const before = vi.fn((_scope: string, _state: { confirmed: boolean }) => {})
		const kit = createKit({
			client: net.client,
			scope: 's',
			adapter: registry.adapter,
			beforeScope: before,
		})
		const errors: Error[] = []
		const off = kit.subscribeScopeErrors((cause) => errors.push(cause))
		const rows = kit.collection({ id: 'rows', query })
		try {
			rows.startSyncImmediate()
			await tick()
			net.open()
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'hidden' }])
			await expect.poll(() => before.mock.calls).toContainEqual(['s', { confirmed: true }])
			await expect.poll(() => errors.length, { timeout: 1000 }).toBe(1)
			await tick()
			expect(errors).toHaveLength(1)
			expect(errors[0]?.name).toBe('ScopeRetiredError')
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).not.toBe('live')
			expect(rows.utils.getWriteState().canDeliver).toBe(false)
			expect(net.mutations()).toHaveLength(0)
		} finally {
			off()
			await kit.close().catch(() => {})
			await net.client.close()
			registry.close()
			await fixture.cleanup()
		}
	})
