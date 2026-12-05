// @vitest-environment node
import { createLiveQueryCollection } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('lifecycle:rows')
// Lifecycle handoffs are the kit's; each case runs on one SDK, alternating.
for (const [sdk, action] of [
	['simple', 'pending'],
	['react', 'switch'],
	['simple', 'purge'],
] as const)
	test(`${sdk} a subscriber can mount during ${action} before the first sync`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query })
		let off: (() => void) | undefined
		const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
		try {
			const leaving =
				action === 'purge' ? kit.purge() : kit.setScope(action === 'pending' ? null : 'B')
			void leaving.catch(() => {})
			expect(() => {
				const subscription = dependent.subscribeChanges(() => {})
				off = () => subscription.unsubscribe()
			}).not.toThrow()
			expect(rows.status).not.toBe('crashed')
			await leaving
			expect(dependent.status).not.toBe('crashed')
		} finally {
			off?.()
			await kit.close().catch(() => {})
			net.open()
			await net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk} async confirmed preparation never marks a first empty visit ready`, async () => {
		const net = nativeClient(sdk)
		const stopHook =
			'watchQuery' in net.client
				? net.client.watchQuery(query, {}).onUpdate(() => {})
				: net.client.onUpdate(query, {}, () => {})
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'A',
			beforeScope: async () => {
				await new Promise((resolve) => setTimeout(resolve, 30))
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
		const frames: { source: string; status: string; count: number }[] = []
		rows.onFirstReady(() =>
			frames.push({ source: 'first-ready', status: rows.status, count: rows.size }),
		)
		dependent.onFirstReady(() =>
			frames.push({
				source: 'dependent-first-ready',
				status: dependent.status,
				count: dependent.size,
			}),
		)
		const off = rows.subscribeChanges(() =>
			frames.push({ source: 'rows', status: rows.status, count: rows.size }),
		)
		const offDependent = dependent.subscribeChanges(() =>
			frames.push({ source: 'dependent', status: dependent.status, count: dependent.size }),
		)
		try {
			net.open()
			await new Promise((resolve) => setTimeout(resolve, 5))
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await new Promise((resolve) => setTimeout(resolve, 5))
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'server' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			await dependent.preload()
			expect(frames.filter((frame) => frame.status === 'ready' && frame.count === 0)).toEqual([])
		} finally {
			off.unsubscribe()
			offDependent.unsubscribe()
			stopHook()
			await kit.close()
			await net.client.close()
		}
	})

for (const [sdk, close] of [
	['simple', 'kit'],
	['react', 'utils'],
	['simple', 'release'],
] as const)
	test(`${sdk} mounting after terminal ${close}.close rejects the closed handle`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, scope: 'A' })
		const rows = kit.collection({ id: 'rows', query })
		try {
			await (close === 'kit'
				? kit.close()
				: close === 'utils'
					? rows.utils.close()
					: rows.utils.release())
			if (close !== 'kit') {
				await kit.setScope('B')
				expect(kit.collection({ id: 'rows', query })).not.toBe(rows)
			}
			const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
			expect(() => dependent.subscribeChanges(() => {})).toThrow('Collection is closed')
		} finally {
			await kit.close().catch(() => {})
			net.open()
			await net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk} repeated loading handoffs replace the producer rather than coalesce reloads`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, scope: 'A' })
		const rows = kit.collection({ id: 'rows', query })
		const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
		const subscription = dependent.subscribeChanges(() => {})
		try {
			await kit.setScope(null)
			await kit.setScope('B')
			await kit.setScope('C')
			net.open()
			await new Promise((resolve) => setTimeout(resolve, 5))
			net.client.setAuth(
				async () => 'C-token',
				() => {},
			)
			await new Promise((resolve) => setTimeout(resolve, 0))
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'C' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			await dependent.preload()
			expect(dependent.toArray.map((row) => row._id)).toEqual(['C'])
		} finally {
			subscription.unsubscribe()
			await kit.close()
			await net.client.close()
		}
	})

test('successive full results during loading remove omitted rows before first readiness', async () => {
	const kit = createKit({
		scope: 'A',
		client: {
			onUpdate(_ref, _args, receive) {
				queueMicrotask(() => {
					receive([{ _id: 'a' }, { _id: 'b' }])
					receive([{ _id: 'a' }])
				})
				const stop = () => {}
				return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
			},
		},
	})
	const rows = kit.collection({ id: 'rows', query })
	const dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
	const frames: number[] = []
	rows.onFirstReady(() => frames.push(rows.size))
	dependent.onFirstReady(() => frames.push(dependent.size))
	const subscription = dependent.subscribeChanges(() => {})
	try {
		await dependent.preload()
		await rows.utils.awaitSync()
		expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
		expect(dependent.toArray.map((row) => row._id)).toEqual(['a'])
		expect(frames).not.toContain(0)
	} finally {
		subscription.unsubscribe()
		await kit.close()
	}
})
