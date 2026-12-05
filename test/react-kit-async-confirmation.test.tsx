// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { expect, test, vi } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('providerAsync:rows')
const key = JSON.stringify([
	1,
	'A',
	'collection',
	'providerAsync:rows',
	'rows',
	null,
	'',
	'{}',
	true,
])
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))
for (const sdk of ['simple', 'react'] as const)
	// 0 ms settles before the network answer and 30 ms after it; longer delays take the same path.
	for (const delay of [0, 30])
		for (const networkDelay of [0, 10])
			test(`${sdk} real provider async beforeScope ${delay}ms network ${networkDelay}ms survives 3 warm loads`, async () => {
				for (let iteration = 0; iteration < 3; iteration++) {
					const net = nativeClient(sdk),
						adapter = memoryAdapter()
					// SAFETY: sdk selects the actual React client in the cast branch; the simple client is adapted through public setAuth.
					const providerClient =
						sdk === 'simple'
							? {
									setAuth: net.client.setAuth.bind(net.client),
									clearAuth: () => net.client.setAuth(async () => null),
								}
							: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
					await adapter.write('A', key, '[{"_id":"saved"}]')
					const calls: boolean[] = [],
						errors: unknown[] = []
					const kit = createKit({
						client: net.client,
						adapter,
						scope: 'A',
						beforeScope: async (_scope, { confirmed }) => {
							calls.push(confirmed)
							await pause(delay)
						},
					})
					const rows = kit.collection({ id: 'rows', query })
					const root = createRoot(document.createElement('div'))
					const fetchAccessToken = async () => 'token'
					const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
					let opened = false
					try {
						await act(async () => {
							root.render(
								createElement(
									ConvexProviderWithAuth,
									{ client: providerClient, useAuth },
									createElement(KitScope, {
										kit,
										scope: 'A',
										identity: 'A',
										onError: (cause) => errors.push(cause),
									}),
								),
							)
							await pause()
						})
						await rows.preload()
						expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
						net.open()
						opened = true
						await pause(networkDelay)
						await act(async () => {
							net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live' }])
							await pause(delay + 5)
						})
						await expect.poll(() => rows.utils.getState().status).toBe('live')
						expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
						expect(errors).toEqual([])
						expect(calls).toEqual([false, true])
					} finally {
						if (!opened) net.open()
						await act(async () => {
							root.unmount()
							await pause()
						})
						await kit.close().catch(() => {})
						await net.client.close()
					}
				}
			}, 30_000)
test('KitScope inline onError uses the latest handler without reopening on a render', async () => {
	const net = nativeClient('react'),
		kit = createKit({ client: net.client, scope: null })
	// SAFETY: nativeClient('react') constructed a ConvexReactClient above.
	const client = net.client as ComponentProps<typeof ConvexProviderWithAuth>['client']
	const calls = vi.spyOn(kit, 'setScope')
	const root = createRoot(document.createElement('div'))
	const fetchAccessToken = async () => 'token'
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	let reports = 0
	const render = () =>
		act(async () => {
			root.render(
				createElement(
					ConvexProviderWithAuth,
					{
						client,
						useAuth,
					},
					createElement(KitScope, {
						kit,
						scope: 'A',
						onError: () => {
							reports++
						},
					}),
				),
			)
			await pause()
		})
	try {
		await render()
		const count = calls.mock.calls.length
		await render()
		await render()
		expect(calls).toHaveBeenCalledTimes(count)
		expect(reports).toBe(0)
	} finally {
		net.open()
		await act(async () => root.unmount())
		await pause()
		await kit.close()
		await net.client.close()
	}
})

for (const sdk of ['simple', 'react'] as const)
	for (const automatic of [false, true])
		test(`${sdk} KitScope reports rejected confirmed opening once (automatic ${automatic}) and clears current rows`, async () => {
			const net = nativeClient(sdk)
			let reject!: (cause: Error) => void
			const held = new Promise<void>((_resolve, no) => {
				reject = no
			})
			void held.catch(() => {})
			const adapter = memoryAdapter()
			await adapter.write('A', key, '[{"_id":"saved"}]')
			const kit = createKit({
				client: net.client,
				adapter,
				scope: 'A',
				beforeScope: (_scope, { confirmed }) => (confirmed ? held : undefined),
			})
			const rows = kit.collection({ id: 'rows', query })
			// Keep the mounted owner observing, but let the native client confirm the
			// initial scope without an outstanding host opening operation.
			const ownerKit = automatic ? { ...kit, setScope: async () => {} } : kit
			const errors: unknown[] = []
			const root = createRoot(document.createElement('div'))
			// SAFETY: the simple client's public auth methods implement the provider contract.
			const client =
				sdk === 'simple'
					? {
							setAuth: net.client.setAuth.bind(net.client),
							clearAuth: () => net.client.setAuth(async () => null),
						}
					: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
			const fetchAccessToken = async () => 'token'
			const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
			try {
				await rows.preload()
				await act(async () => {
					root.render(
						createElement(
							ConvexProviderWithAuth,
							{ client, useAuth },
							createElement(KitScope, {
								kit: ownerKit,
								scope: 'A',
								onError: (cause) => errors.push(cause),
							}),
						),
					)
					await pause()
				})
				net.open()
				await pause()
				await act(async () => {
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live' }])
					await pause(20)
				})
				await expect.poll(() => rows.utils.getState().status).toBe('live')
				await act(async () => {
					reject(new Error('do not open'))
					await pause(20)
				})
				await expect.poll(() => errors.length).toBe(1)
				expect(
					errors.every((cause) => cause instanceof Error && cause.message === 'do not open'),
				).toBe(true)
				expect(rows.toArray).toEqual([])
				expect(rows.utils.getState().status).not.toBe('live')
				expect(rows.utils.getWriteState().canDeliver).toBe(false)
			} finally {
				await act(async () => {
					root.unmount()
					await pause()
				})
				await kit.close().catch(() => {})
				await net.client.close()
			}
		})
