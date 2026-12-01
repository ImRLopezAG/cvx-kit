// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { clientBoundary } from '../src/sync/client'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.

const query = makeFunctionReference<'query', {}, { _id: string }[] | null>('rows:resync')
for (const sdk of ['simple', 'react'] as const)
	for (const resultKind of ['list', 'null'] as const)
		for (const outcome of ['success', 'failure'] as const)
			test(`${sdk}: ${resultKind} unchanged reconnect ${outcome} settles refresh and readiness`, async () => {
				const value = resultKind === 'list' ? [{ _id: 'same' }] : null
				const net = nativeClient(sdk)
				const rows = kitCollection({
					auth: false,
					id: 'rows',
					scope: 'resync',
					client: net.client,
					query,
				})
				try {
					void rows.preload().catch(() => {})
					net.open()
					net.transition(net.adds()[0]!.queryId, 'success', value)
					await rows.utils.awaitSync()
					net.disconnect()
					let settled = false
					const refresh = rows.utils.refresh().then(
						() => {
							settled = true
						},
						(error) => {
							settled = true
							throw error
						},
					)
					void refresh.catch(() => {})
					await new Promise((r) => setTimeout(r, 5))
					expect(settled).toBe(false)
					await net.reconnect()
					await new Promise((r) => setTimeout(r, 5))
					expect(settled).toBe(false)
					net.transition(net.adds()[0]!.queryId, outcome, value)
					await expect.poll(() => settled).toBe(true)
					if (outcome === 'success') {
						await refresh
						await rows.utils.awaitSync()
						expect(rows.utils.getState().status).toBe('live')
						expect(rows.toArray.map((row) => row._id)).toEqual(
							resultKind === 'list' ? ['same'] : [],
						)
					} else {
						await expect(refresh).rejects.toThrow()
						expect(rows.utils.getState().status).toBe('error')
						expect(rows.toArray).toEqual([])
					}
				} finally {
					await rows.utils.close()
					await net.client.close()
				}
			})

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: disconnected refresh remains pending until owner cancellation`, async () => {
		const net = nativeClient(sdk)
		const rows = kitCollection({
			auth: false,
			id: 'rows',
			scope: 'offline-owner',
			client: net.client,
			query,
		})
		try {
			void rows.preload().catch(() => {})
			net.open()
			net.transition(net.adds()[0]!.queryId, 'success', [])
			await rows.utils.awaitSync()
			net.disconnect()
			let settled = false
			const read = rows.utils.refresh().finally(() => {
				settled = true
			})
			void read.catch(() => {})
			await new Promise((r) => setTimeout(r, 10))
			expect(settled).toBe(false)
			await rows.utils.release()
			await expect(read).rejects.toThrow('owner')
			expect(net.client.connectionState().isWebSocketConnected).toBe(false)
		} finally {
			await rows.utils.close()
			await net.client.close()
		}
	})

test('close observation preserves receiver, exact return, arguments, repeated calls and native exceptions', () => {
	const calls: { receiver: unknown; args: unknown[] }[] = []
	const result = Promise.resolve()
	const failure = new Error('native-close-failure')
	const client: KitClient & { close(...args: unknown[]): Promise<void> } = {
		subscribeToConnectionState: () => () => {
			throw new Error('observer-teardown')
		},
		watchQuery: () => ({
			onUpdate: () => () => {},
			localQueryResult: () => undefined,
			journal: () => undefined,
		}),
		close(...args) {
			calls.push({ receiver: this, args })
			if (args[0] === 'throw') throw failure
			return result
		},
	}
	const receiver = { marker: true }
	clientBoundary(client)
	expect(client.close.call(receiver, 'first')).toBe(result)
	expect(client.close('second')).toBe(result)
	expect(() => client.close('throw')).toThrow(failure)
	expect(calls).toEqual([
		{ receiver, args: ['first'] },
		{ receiver: client, args: ['second'] },
		{ receiver: client, args: ['throw'] },
	])
})
