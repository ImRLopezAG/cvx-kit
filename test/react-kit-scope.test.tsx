// @vitest-environment jsdom
import { Component, StrictMode, createElement, type ReactNode } from 'react'
import { act } from 'react-dom/test-utils'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth, type ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { expect, test, vi } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit } from '../src/sync'
import { refusalIdentity } from '../src/sync/refusal'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('gate:rows')
const key = (scope: string) =>
	JSON.stringify([1, scope, 'collection', 'gate:rows', 'rows', null, '', '{}', true])
const pause = () => new Promise((resolve) => setTimeout(resolve, 0))

test.each(['remount', 'strict remount', 'separate commits', 'identity remount', 'scope remount'])(
	'KitScope %s preserves scope only for the same confirmed identity',
	async (mode) => {
		const fixture = await testStorage('memory')
		const net = nativeClient('react')
		// SAFETY: nativeClient('react') constructs a ConvexReactClient.
		const client = net.client as ConvexReactClient
		const stop = client.watchQuery(query, {}).onUpdate(() => {})
		const beforeScope = vi.fn()
		const kit = createKit({ client, adapter: fixture.store, scope: null, beforeScope })
		const rows = kit.collection({ id: 'rows', query })
		const calls = vi.spyOn(kit, 'setScope')
		const root = createRoot(document.createElement('div'))
		let mount = 0
		let identity = 'a'
		let scope = 'shared'
		let fetchAccessToken = async () => 'token-a'
		const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
		const render = () =>
			act(async () => {
				if (mode === 'separate commits' && mount > 0)
					flushSync(() => root.render(createElement(ConvexProviderWithAuth, { client, useAuth })))
				const child = createElement(KitScope, {
					kit,
					scope,
					identity: mode === 'scope remount' ? undefined : identity,
					key: mount,
				})
				flushSync(() =>
					root.render(
						createElement(
							ConvexProviderWithAuth,
							{ client, useAuth },
							mode === 'strict remount' ? createElement(StrictMode, {}, child) : child,
						),
					),
				)
				await pause()
			})
		try {
			const ready = rows.preload()
			await render()
			net.open()
			await pause()
			await act(async () => {
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
				await pause()
			})
			await ready
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
			const preparations = beforeScope.mock.calls.length
			calls.mockClear()
			mount++
			if (mode === 'identity remount') identity = 'b'
			if (mode === 'scope remount') scope = 'other'
			await render()
			if (mode === 'identity remount' || mode === 'scope remount') {
				expect(calls.mock.calls.map(([scope]) => scope)).toEqual([null])
				expect(rows.toArray).toEqual([])
				// Query traffic with the old fetcher must not confirm a new identity.
				await act(async () => {
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'stale' }])
					await pause()
				})
				expect(calls.mock.calls.map(([scope]) => scope)).toEqual([null])
			} else {
				expect(calls).not.toHaveBeenCalled()
				expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
			}
			expect(beforeScope).toHaveBeenCalledTimes(preparations)
			if (mode === 'identity remount' || mode === 'scope remount') {
				fetchAccessToken = async () => 'token-b'
				await render()
				expect(calls.mock.calls.some(([next]) => next !== null)).toBe(false)
				await act(async () => {
					net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'b' }])
					await pause()
				})
				expect(calls.mock.calls.at(-1)?.[0]).toBe(scope)
			}
			calls.mockClear()
			act(() => root.unmount())
			expect(calls).not.toHaveBeenCalled()
			await Promise.resolve()
			expect(calls.mock.calls.map(([scope]) => scope)).toEqual([null])
		} finally {
			await act(async () => root.unmount())
			await kit.close()
			stop()
			await client.close()
			await fixture.cleanup()
		}
	},
)

// The adapter is incidental here: memory and one asynchronous durable store.
test.each(['memory', 'indexeddb'] as const)(
	'%s KitScope real provider confirms sign-in and identity changes before saving',
	async (kind) => {
		const fixture = await testStorage(kind)
		const net = nativeClient('react')
		// SAFETY: nativeClient('react') constructs a ConvexReactClient.
		const client = net.client as ConvexReactClient
		const stop = client.watchQuery(query, {}).onUpdate(() => {})
		const kit = createKit({ client, adapter: fixture.store, scope: null })
		const rows = kit.collection({ id: 'rows', query })
		const container = document.createElement('div')
		const root = createRoot(container)
		let scope: string | null = 'a'
		let signedIn = true
		let fetchAccessToken = async () => 'token-a'
		const useAuth = () => ({ isLoading: false, isAuthenticated: signedIn, fetchAccessToken })
		const calls = vi.spyOn(kit, 'setScope')
		async function render() {
			await act(async () => {
				root.render(
					createElement(
						StrictMode,
						{},
						createElement(
							ConvexProviderWithAuth,
							{ client, useAuth },
							createElement(KitScope, { kit, scope }),
						),
					),
				)
				await pause()
			})
		}
		async function answer(id: string) {
			await act(async () => {
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: id }])
				await pause()
			})
		}
		try {
			const ready = rows.preload()
			await render()
			net.open()
			await pause()
			expect(calls.mock.calls.some(([s]) => s === 'a')).toBe(false)
			await answer('a')
			await ready
			await expect.poll(() => fixture.store.read('a', key('a'))).toBe('[{"_id":"a"}]')
			// Same-viewer token rotation must not unnecessarily close the scope.
			calls.mockClear()
			await render()
			await answer('a-refreshed')
			expect(calls.mock.calls.some(([s]) => s === null)).toBe(false)
			await fixture.store.mark('b', refusalIdentity('b', 'gate:rows', {}))
			calls.mockClear()
			scope = 'b'
			fetchAccessToken = async () => 'token-b'
			await render()
			expect(calls.mock.calls[0]?.[0]).toBe(null)
			expect(calls.mock.calls.some(([s]) => s === 'b')).toBe(false)
			expect(await fixture.store.read('b', key('b'))).toBeUndefined()
			expect(await fixture.store.pending('b')).toContain(refusalIdentity('b', 'gate:rows', {}))
			await answer('b')
			// The confirming answer predates opening the durably refused scope.
			await expect.poll(() => calls.mock.calls.some(([s]) => s === 'b')).toBe(true)
			await calls.mock.results[calls.mock.calls.findIndex(([s]) => s === 'b')]!.value
			await expect(rows.utils.awaitSync()).rejects.toThrow()
			await answer('b')
			await expect.poll(() => fixture.store.read('b', key('b'))).toBe('[{"_id":"b"}]')
			// A different organisation with the same token fetcher has no confirmation cycle.
			scope = 'b:org2'
			calls.mockClear()
			await render()
			await answer('org2-unconfirmed')
			expect(calls.mock.calls.some(([s]) => s === 'b:org2')).toBe(false)
			expect(await fixture.store.entries('b:org2')).toEqual([])
			fetchAccessToken = async () => 'token-org2'
			await render()
			await answer('org2-confirmed')
			await expect
				.poll(() => fixture.store.read('b:org2', key('b:org2')))
				.toBe('[{"_id":"org2-confirmed"}]')
			signedIn = false
			scope = null
			await render()
			expect(calls.mock.calls.at(-1)?.[0]).toBe(null)
			calls.mockClear()
			await act(async () => root.unmount())
			expect(calls.mock.calls.at(-1)?.[0]).toBe(null)
		} finally {
			await act(async () => root.unmount())
			await kit.close()
			stop()
			await client.close()
			await fixture.cleanup()
		}
	},
)

test('KitScope remount shares an in-flight open and reports its failure to the mounted handler', async () => {
	const fixture = await testStorage('memory')
	const net = nativeClient('react')
	// SAFETY: nativeClient('react') constructs a ConvexReactClient.
	const client = net.client as ConvexReactClient
	const stop = client.watchQuery(query, {}).onUpdate(() => {})
	let rejectOpen!: (cause: Error) => void
	const opening = new Promise<void>((_, reject) => {
		rejectOpen = reject
	})
	const beforeScope = vi.fn(() => opening)
	const kit = createKit({ client, adapter: fixture.store, scope: null, beforeScope })
	const calls = vi.spyOn(kit, 'setScope')
	const onError = vi.fn()
	const root = createRoot(document.createElement('div'))
	const fetchAccessToken = async () => 'token-a'
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	const render = (key: number) =>
		act(async () => {
			root.render(
				createElement(
					ConvexProviderWithAuth,
					{ client, useAuth },
					createElement(KitScope, { kit, scope: 'a', identity: 'a', key, onError }),
				),
			)
			await pause()
		})
	try {
		await render(0)
		net.open()
		await pause()
		await act(async () => {
			net.transition(net.adds().at(-1)!.queryId, 'success', [])
			await pause()
		})
		expect(beforeScope).toHaveBeenCalledTimes(1)
		calls.mockClear()
		await render(1)
		expect(calls).not.toHaveBeenCalled()
		expect(beforeScope).toHaveBeenCalledTimes(1)
		const failure = new Error('preparation failed after remount')
		await act(async () => {
			rejectOpen(failure)
			await pause()
		})
		expect(calls.mock.calls.map(([scope]) => scope)).toEqual([null])
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
	} finally {
		await act(async () => root.unmount())
		await kit.close()
		stop()
		await client.close()
		await fixture.cleanup()
	}
})

test('KitScope keeps rows during real SDK same-viewer scheduled token refresh', async () => {
	vi.useFakeTimers()
	const fixture = await testStorage('memory')
	const net = nativeClient('react')
	// SAFETY: the fixture constructs the selected React SDK client.
	const client = net.client as ConvexReactClient
	const stop = client.watchQuery(query, {}).onUpdate(() => {})
	const kit = createKit({ client, adapter: fixture.store, scope: null })
	const rows = kit.collection({ id: 'rows', query })
	const calls = vi.spyOn(kit, 'setScope')
	let fetches = 0
	const fetchAccessToken = vi.fn(async () => {
		const iat = Math.floor(Date.now() / 1000)
		const payload = { iat, exp: iat + (++fetches < 3 ? 11 : 3600), jti: String(fetches) }
		return `e30.${btoa(JSON.stringify(payload))}.signature`
	})
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	const root = createRoot(document.createElement('div'))
	const flush = async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve()
	}
	try {
		const ready = rows.preload()
		await act(async () => {
			root.render(
				createElement(
					ConvexProviderWithAuth,
					{ client, useAuth },
					createElement(KitScope, { kit, scope: 'a' }),
				),
			)
			await flush()
		})
		net.open()
		await flush()
		await act(async () => {
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
			await flush()
		})
		await ready
		// Confirmation of the cached token immediately fetches a fresh one.
		expect(fetchAccessToken).toHaveBeenCalledTimes(2)
		await act(async () => {
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
			await flush()
		})
		await rows.utils.awaitSync()
		expect(await fixture.store.read('a', key('a'))).toBe('[{"_id":"a"}]')
		calls.mockClear()
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000)
			await flush()
		})
		expect(fetchAccessToken).toHaveBeenCalledTimes(3)
		expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
		await act(async () => {
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
			await flush()
		})
		expect(calls.mock.calls.some(([s]) => s === null)).toBe(false)
		expect(rows.toArray.map((row) => row._id)).toEqual(['a'])
	} finally {
		await act(async () => root.unmount())
		await kit.close()
		stop()
		await client.close()
		await fixture.cleanup()
		vi.useRealTimers()
	}
})

test.each(['memory', 'indexeddb'] as const)(
	'%s KitScope preserves a matching fresh initial scope while Convex is loading',
	async (kind) => {
		const fixture = await testStorage(kind)
		await fixture.store.write('a', key('a'), '[{"_id":"saved-a"}]')
		const net = nativeClient('react')
		// SAFETY: this fixture constructs the selected React SDK client.
		const client = net.client as ConvexReactClient
		const beforeScope = vi.fn()
		const kit = createKit({ client, adapter: fixture.store, scope: 'a', beforeScope })
		const calls = vi.spyOn(kit, 'setScope')
		const rows = kit.collection({ id: 'rows', query })
		rows.startSyncImmediate()
		let mount = 0
		const root = createRoot(document.createElement('div'))
		const fetchAccessToken = async () => new Promise<string>(() => {})
		const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
		try {
			const render = () =>
				act(async () => {
					root.render(
						createElement(
							StrictMode,
							{},
							createElement(
								ConvexProviderWithAuth,
								{ client, useAuth },
								createElement(KitScope, { kit, scope: 'a', key: mount }),
							),
						),
					)
					await pause()
				})
			await render()
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['saved-a'])
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved-a'])
			expect(rows.utils.getState().status).toBe('historical')
			expect(beforeScope.mock.calls).toEqual([['a', { confirmed: false }]])
			calls.mockClear()
			mount++
			await render()
			expect(calls).not.toHaveBeenCalled()
			expect(beforeScope).toHaveBeenCalledTimes(1)
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved-a'])
			// A genuine unmount leaves the initial scope and revokes its preview privilege.
			await act(async () => {
				root.render(
					createElement(StrictMode, {}, createElement(ConvexProviderWithAuth, { client, useAuth })),
				)
				await pause()
			})
			expect(calls.mock.calls.at(-1)?.[0]).toBe(null)
			expect(rows.toArray).toEqual([])
			mount++
			await render()
			expect(kit.initialScope).toBeNull()
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).toBe('loading')
			expect(beforeScope.mock.calls).toEqual([
				['a', { confirmed: false }],
				['a', { confirmed: false }],
			])
		} finally {
			await act(async () => root.unmount())
			await kit.close()
			net.open()
			await client.close()
			await fixture.cleanup()
		}
	},
)

test('KitScope separates confirmed token identity from a query-derived partition', async () => {
	const net = nativeClient('react')
	// SAFETY: nativeClient('react') constructs a ConvexReactClient.
	const client = net.client as ConvexReactClient
	const calls: (string | null)[] = []
	const kit = {
		setScope: async (scope: string | null) => {
			calls.push(scope)
		},
	}
	const root = createRoot(document.createElement('div'))
	const fetchAccessToken = async () => 'token'
	const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
	let scope = 'a:grants1',
		identity = 'a'
	const render = () =>
		act(async () => {
			root.render(
				createElement(
					ConvexProviderWithAuth,
					{ client, useAuth },
					createElement(KitScope, { kit, scope, identity }),
				),
			)
			await pause()
		})
	try {
		await render()
		net.open()
		await pause()
		// A real query transition confirms the provider's token.
		const stop = client.watchQuery(query, {}).onUpdate(() => {})
		net.transition(net.adds().at(-1)!.queryId, 'success', [])
		await act(async () => {
			await pause()
		})
		expect(calls.at(-1)).toBe('a:grants1')
		calls.length = 0
		scope = 'a:grants2'
		await render()
		expect(calls).toEqual(['a:grants2'])
		calls.length = 0
		identity = 'b'
		scope = 'b:grants1'
		await render()
		expect(calls).toEqual([null])
		stop()
	} finally {
		await act(async () => root.unmount())
		await client.close()
	}
})

test('KitScope invalidates initial preservation when token identity changes during loading', async () => {
	const net = nativeClient('react')
	// SAFETY: the React fixture constructs a ConvexReactClient.
	const client = net.client as ConvexReactClient
	const calls: (string | null)[] = []
	const kit = {
		initialScope: 'shared',
		setScope: async (scope: string | null) => {
			calls.push(scope)
		},
	}
	const useAuth = () => ({
		isLoading: true,
		isAuthenticated: false,
		fetchAccessToken: async () => null,
	})
	const root = createRoot(document.createElement('div'))
	const render = (identity: string) =>
		act(async () => {
			root.render(
				createElement(
					ConvexProviderWithAuth,
					{ client, useAuth },
					createElement(KitScope, { kit, scope: 'shared', identity }),
				),
			)
			await pause()
		})
	try {
		await render('a')
		expect(calls.at(-1)).toBe('shared')
		calls.length = 0
		await render('b')
		expect(calls.at(-1)).toBeNull()
	} finally {
		await act(async () => root.unmount())
		net.open()
		await client.close()
	}
})

class ScopeFailureBoundary extends Component<
	{ children: ReactNode; caught: Error[] },
	{ failed: boolean }
> {
	state = { failed: false }
	static getDerivedStateFromError() {
		return { failed: true }
	}
	componentDidCatch(error: Error) {
		this.props.caught.push(error)
	}
	render() {
		return this.state.failed ? null : this.props.children
	}
}

test.each(['default', 'handler'] as const)(
	'KitScope %s failure stays pending without throwing and retries on auth confirmation',
	async (mode) => {
		const net = nativeClient('react')
		// SAFETY: this fixture constructs the selected React SDK client.
		const client = net.client as ConvexReactClient
		const stop = client.watchQuery(query, {}).onUpdate(() => {})
		const failure = new Error('scope opening failed')
		const calls: (string | null)[] = []
		let fail = true
		let visible = false
		let scope = 'a'
		const kit = {
			initialScope: 'a',
			async setScope(scope: string | null) {
				calls.push(scope)
				if (scope && fail) throw failure
				visible = scope !== null
			},
		}
		const caught: Error[] = []
		const onError = vi.fn()
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
		const fetchAccessToken = async () => 'token-a'
		const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
		const root = createRoot(document.createElement('div'))
		net.open()
		const render = () =>
			act(async () => {
				root.render(
					createElement(ScopeFailureBoundary, {
						caught,
						children: createElement(
							ConvexProviderWithAuth,
							{ client, useAuth },
							createElement(KitScope, {
								kit,
								scope,
								identity: 'a',
								onError: mode === 'handler' ? onError : undefined,
							}),
						),
					}),
				)
				await pause()
			})
		try {
			await render()
			expect(caught).toEqual([])
			expect(calls.at(-1)).toBeNull()
			expect(visible).toBe(false)
			if (mode === 'handler') expect(onError).toHaveBeenCalledWith(failure)
			else expect(logged).toHaveBeenCalledWith(expect.stringContaining('KitScope'), failure)
			fail = false
			await pause()
			await act(async () => {
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'a' }])
				await pause()
			})
			expect(calls.at(-1)).toBe('a')
			expect(visible).toBe(true)
			fail = true
			scope = 'a:denied'
			await render()
			expect(caught).toEqual([])
			expect(calls.at(-1)).toBeNull()
			expect(visible).toBe(false)
			fail = false
			scope = 'a:recovered'
			await render()
			expect(calls.at(-1)).toBe(scope)
			expect(visible).toBe(true)
		} finally {
			await act(async () => root.unmount())
			logged.mockRestore()
			stop()
			await client.close()
		}
	},
)

test.each(['opening', 'retirement'] as const)(
	'KitScope reports a separate cleanup failure after %s failure',
	async (mode) => {
		const net = nativeClient('react')
		// SAFETY: this fixture constructs a React SDK client.
		const client = net.client as ConvexReactClient
		const initial = new Error('opening storage failure')
		const cleanup = new Error('cleanup storage failure')
		const onError = vi.fn()
		let report: ((cause: Error) => void) | undefined
		const kit = {
			initialScope: 'a',
			async setScope(scope: string | null) {
				if (scope === null) throw cleanup
				if (mode === 'opening') throw initial
			},
			subscribeScopeErrors(listener: (cause: Error) => void) {
				report = listener
				return () => {}
			},
		}
		const useAuth = () => ({
			isLoading: true,
			isAuthenticated: false,
			fetchAccessToken: async () => null,
		})
		const root = createRoot(document.createElement('div'))
		try {
			await act(async () => {
				root.render(
					createElement(
						ConvexProviderWithAuth,
						{ client, useAuth },
						createElement(KitScope, { kit, scope: 'a', onError }),
					),
				)
				await pause()
			})
			if (mode === 'retirement')
				await act(async () => {
					report!(initial)
					await pause()
				})
			expect(onError).toHaveBeenCalledWith(initial)
			expect(onError).toHaveBeenCalledWith(cleanup)
		} finally {
			await act(async () => {
				root.unmount()
				await pause()
			})
			net.open()
			await client.close()
		}
	},
)
