// @vitest-environment jsdom
import { act, createElement, StrictMode, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProviderWithAuth } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { expect, test, vi } from 'vite-plus/test'
import { KitScope } from '../src/react'
import {
	createKit,
	memoryAdapter,
	openedScopeRegistry,
	ScopeRetiredError,
	type SyncPersistence,
} from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const query = makeFunctionReference<'query', {}, { _id: string }[]>('ownership:rows')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
type Driver = { key: string; scope: string; identity: string; onError?: (cause: unknown) => void }

function fixture(
	sdk: 'simple' | 'react',
	strict = false,
	beforeScope?: (scope: string, context: { confirmed: boolean }) => Promise<void>,
	adapter?: SyncPersistence,
	initialScope: string | null = null,
) {
	const net = nativeClient(sdk)
	// SAFETY: simple uses only the public auth facade; the other branch constructs the React SDK.
	const client =
		sdk === 'simple'
			? {
					setAuth: net.client.setAuth.bind(net.client),
					clearAuth: () => net.client.setAuth(async () => null),
				}
			: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
	const kit = createKit({ client: net.client, scope: initialScope, beforeScope, adapter })
	const rows = kit.collection({ id: 'rows', query })
	rows.startSyncImmediate()
	const calls = vi.spyOn(kit, 'setScope')
	const root = createRoot(document.createElement('div'))
	let fetchAccessToken = async () => 'token-A'
	let loading = false
	const useAuth = () => ({ isLoading: loading, isAuthenticated: !loading, fetchAccessToken })
	return {
		net,
		kit,
		rows,
		calls,
		loading() {
			loading = true
		},
		rotate() {
			fetchAccessToken = async () => 'token-B'
		},
		async render(drivers: Driver[]) {
			await act(async () => {
				const children = drivers.map((driver) => createElement(KitScope, { ...driver, kit }))
				root.render(
					createElement(
						ConvexProviderWithAuth,
						{ client, useAuth },
						strict ? createElement(StrictMode, {}, children) : children,
					),
				)
				await pause()
			})
		},
		async answer(id = 'A') {
			await act(async () => {
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: id }])
				await pause()
			})
		},
		async close() {
			await act(async () => {
				root.unmount()
				await pause()
			})
			await kit.close()
			await net.client.close()
		},
	}
}
const a = (key: string): Driver => ({ key, scope: 'A', identity: 'viewer-A' })

// KitScope ownership is SDK-independent; provider auth on both SDKs is covered in
// react-kit-async-confirmation and react-kit-same-viewer-auth-return.
for (const sdk of ['react'] as const) {
	test(`${sdk} failed opening can reopen after the final owner unmounts`, async () => {
		let fail = true
		const f = fixture(sdk, false, async () => {
			if (fail) throw new Error('opening rejected')
		})
		const onError = vi.fn()
		try {
			await f.render([{ ...a('owner'), onError }])
			f.net.open()
			await f.answer()
			await expect.poll(() => onError.mock.calls.length).toBe(1)
			await f.render([])
			fail = false
			f.calls.mockClear()
			await f.render([{ ...a('replacement'), onError }])
			expect(f.calls.mock.calls.map(([scope]) => scope)).toContain('A')
			await f.answer('recovered')
			await expect.poll(() => f.rows.toArray.map((row) => row._id)).toEqual(['recovered'])
			expect(onError).toHaveBeenCalledTimes(1)
		} finally {
			await f.close()
		}
	})
	test(`${sdk} failed opening followed by explicit retry still suspends on provider loading`, async () => {
		let fail = true
		const f = fixture(sdk, false, async () => {
			if (fail) throw new Error('opening rejected')
		})
		const onError = vi.fn()
		try {
			await f.render([{ ...a('owner'), onError }])
			f.net.open()
			await f.answer()
			await expect.poll(() => onError.mock.calls.length).toBe(1)
			fail = false
			await act(async () => {
				await f.kit.setScope('A')
			})
			await f.answer('recovered')
			await expect.poll(() => f.rows.toArray.map((row) => row._id)).toEqual(['recovered'])
			f.calls.mockClear()
			f.loading()
			await f.render([{ ...a('owner'), onError }])
			expect(f.calls.mock.calls.map(([scope]) => scope)).toContain(null)
			expect(f.rows.toArray).toEqual([])
			expect(f.rows.utils.getWriteState().canDeliver).toBe(false)
			expect(onError).toHaveBeenCalledTimes(1)
		} finally {
			await f.close()
		}
	})
	for (const strict of [false, true])
		for (const removed of ['first', 'last'])
			test(`${sdk} matching owners retain one open after removing ${removed}, strict ${strict}`, async () => {
				const f = fixture(sdk, strict)
				try {
					await f.render([a('first'), a('last')])
					f.net.open()
					await f.answer()
					await expect
						.poll(() => f.rows.toArray.map((row) => row._id), { timeout: 2000 })
						.toEqual(['A'])
					expect(f.calls.mock.calls.filter(([scope]) => scope === 'A')).toHaveLength(1)
					f.calls.mockClear()
					await f.render([a('last'), a('first')])
					await f.render([a(removed === 'first' ? 'last' : 'first')])
					expect(f.calls).not.toHaveBeenCalled()
					await expect
						.poll(() => f.rows.toArray.map((row) => row._id), { timeout: 2000 })
						.toEqual(['A'])
					await f.render([])
					expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual([null])
					expect(f.rows.toArray).toEqual([])
				} finally {
					await f.close()
				}
			})

	for (const conflict of ['identity', 'scope'] as const)
		for (const reverse of [false, true])
			test(`${sdk} ${conflict} conflict fails closed in either mount order (${reverse}) and recovers`, async () => {
				const f = fixture(sdk, true)
				const first = vi.fn(),
					second = vi.fn()
				const left = { ...a('first'), onError: first }
				const right = { ...a('last'), [conflict]: 'different', onError: second }
				const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
				try {
					await f.render([left])
					f.net.open()
					await f.answer()
					f.calls.mockClear()
					await f.render(reverse ? [right, left] : [left, right])
					expect(f.rows.toArray).toEqual([])
					expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual([null])
					expect(first).toHaveBeenCalledTimes(1)
					expect(second).toHaveBeenCalledTimes(1)
					expect(first.mock.calls[0]![0]).toBeInstanceOf(Error)
					expect(warning).toHaveBeenCalledWith(expect.stringContaining('incompatible'))
					f.calls.mockClear()
					await f.render(reverse ? [left, right] : [right, left])
					await f.answer('must-stay-hidden')
					expect(f.calls).not.toHaveBeenCalled()
					expect(f.rows.toArray).toEqual([])
					expect(first).toHaveBeenCalledTimes(1)
					expect(second).toHaveBeenCalledTimes(1)
					await f.render([left])
					expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual(['A'])
					await f.answer('recovered')
					expect(f.rows.toArray.map((row) => row._id)).toEqual(['recovered'])
				} finally {
					warning.mockRestore()
					await f.close()
				}
			})

	test(`${sdk} matching owners share an in-flight open and its failure reaches latest surviving handler`, async () => {
		let reject!: (cause: Error) => void
		const opening = new Promise<void>((_, fail) => {
			reject = fail
		})
		const beforeScope = vi.fn(() => opening)
		const f = fixture(sdk, true, beforeScope)
		const old = vi.fn(),
			latest = vi.fn(),
			removed = vi.fn()
		try {
			await f.render([
				{ ...a('first'), onError: old },
				{ ...a('last'), onError: removed },
			])
			f.net.open()
			await f.answer()
			expect(beforeScope).toHaveBeenCalledTimes(1)
			f.calls.mockClear()
			await f.render([{ ...a('first'), onError: latest }])
			expect(f.calls).not.toHaveBeenCalled()
			const failure = new Error('held preparation failed')
			await act(async () => {
				reject(failure)
				await pause()
			})
			expect(latest).toHaveBeenCalledExactlyOnceWith(failure)
			expect(old).not.toHaveBeenCalled()
			expect(removed).not.toHaveBeenCalled()
			expect(f.rows.toArray).toEqual([])
		} finally {
			await f.close()
		}
	})
	for (const conflict of ['identity', 'scope'] as const)
		test(`${sdk} removing the original conflicting owner respects the surviving identity fence (${conflict})`, async () => {
			const f = fixture(sdk, true)
			const onError = vi.fn()
			const left = { ...a('first'), onError }
			const right = { ...a('last'), [conflict]: 'different', onError }
			const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
			try {
				await f.render([left])
				f.net.open()
				await f.answer()
				await f.render([left, right])
				f.calls.mockClear()
				await f.render([right])
				if (conflict === 'identity') {
					expect(f.calls.mock.calls.some(([scope]) => scope !== null)).toBe(false)
					await f.answer('old-identity')
					expect(f.rows.toArray).toEqual([])
					f.rotate()
					await f.render([right])
					await f.answer('new-identity')
				} else {
					expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual(['different'])
					await f.answer('new-partition')
				}
				expect(f.rows.toArray.map((row) => row._id)).toEqual([
					conflict === 'identity' ? 'new-identity' : 'new-partition',
				])
			} finally {
				warning.mockRestore()
				await f.close()
			}
		})

	test(`${sdk} a different-identity remount waits for fresh confirmation`, async () => {
		const f = fixture(sdk, true)
		try {
			await f.render([a('first')])
			f.net.open()
			await f.answer()
			f.calls.mockClear()
			const next = { ...a('replacement'), identity: 'viewer-B' }
			await f.render([next])
			expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual([null])
			expect(f.rows.toArray).toEqual([])
			await f.answer('stale')
			expect(f.rows.toArray).toEqual([])
			f.rotate()
			await f.render([next])
			await f.answer('B')
			expect(f.rows.toArray.map((row) => row._id)).toEqual(['B'])
		} finally {
			await f.close()
		}
	})

	test(`${sdk} conflict cancels an in-flight open and recovers after its late completion`, async () => {
		let release!: () => void
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		let hold = true
		const f = fixture(sdk, true, () => (hold ? held : Promise.resolve()))
		const onError = vi.fn()
		const left = { ...a('first'), onError }
		const right = { ...a('last'), scope: 'other', onError }
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			await f.render([left])
			f.net.open()
			await f.answer()
			await f.render([left, right])
			f.calls.mockClear()
			await act(async () => {
				hold = false
				release()
				await pause()
			})
			expect(f.rows.toArray).toEqual([])
			expect(f.calls).not.toHaveBeenCalled()
			await f.render([left])
			await f.answer('recovered')
			expect(f.rows.toArray.map((row) => row._id)).toEqual(['recovered'])
		} finally {
			release()
			warning.mockRestore()
			await f.close()
		}
	})

	test(`${sdk} retirement notifies each mounted owner using its latest handler`, async () => {
		const registry = openedScopeRegistry({ adapter: memoryAdapter(), deployment: 'ownership' })
		await registry.activate('A')
		const f = fixture(sdk, true, undefined, registry.adapter)
		const old = vi.fn(),
			latest = vi.fn(),
			other = vi.fn()
		try {
			await f.render([
				{ ...a('first'), onError: old },
				{ ...a('last'), onError: other },
			])
			f.net.open()
			await f.answer()
			await f.render([
				{ ...a('first'), onError: latest },
				{ ...a('last'), onError: other },
			])
			await act(async () => {
				await registry.purgeOtherScopes({ keep: 'B' })
				await pause()
			})
			expect(old).not.toHaveBeenCalled()
			expect(latest).toHaveBeenCalledTimes(1)
			expect(other).toHaveBeenCalledTimes(1)
			expect(latest.mock.calls[0]![0]).toBeInstanceOf(ScopeRetiredError)
			expect(f.rows.toArray).toEqual([])
			await f.render([])
			await registry.activate('A')
			await registry.purgeOtherScopes({ keep: 'B' })
			expect(latest).toHaveBeenCalledTimes(1)
			expect(other).toHaveBeenCalledTimes(1)
		} finally {
			await f.close()
			registry.close()
		}
	})
	test(`${sdk} matching owners confirm a shared initial preview without a transient pending switch`, async () => {
		const adapter = memoryAdapter()
		const key = JSON.stringify([
			1,
			'A',
			'collection',
			'ownership:rows',
			'rows',
			null,
			'',
			'{}',
			true,
		])
		await adapter.write('A', key, '[{"_id":"saved"}]')
		const preparations: boolean[] = []
		const f = fixture(
			sdk,
			true,
			async (_scope, { confirmed }) => {
				preparations.push(confirmed)
			},
			adapter,
			'A',
		)
		try {
			await f.render([a('first'), a('last')])
			expect(f.rows.toArray.map((row) => row._id)).toEqual(['saved'])
			f.calls.mockClear()
			f.net.open()
			await f.answer('confirmed')
			expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual(['A'])
			expect(preparations).toEqual([false, true])
			expect(f.rows.toArray.map((row) => row._id)).toEqual(['confirmed'])
		} finally {
			await f.close()
		}
	})
	for (const conflict of ['identity', 'scope'] as const)
		for (const reverse of [false, true])
			test(`${sdk} initially conflicting ${conflict} drivers never request an owner scope (${reverse})`, async () => {
				const f = fixture(sdk, true)
				const first = vi.fn(),
					second = vi.fn()
				const left = { ...a('first'), onError: first }
				const right = { ...a('last'), [conflict]: 'different', onError: second }
				const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
				try {
					await f.render(reverse ? [right, left] : [left, right])
					f.net.open()
					await f.answer('initial-public-query')
					await f.render(reverse ? [left, right] : [right, left])
					// An initial null kit permits public queries; no owner may open its scoped lifetime.
					expect(f.calls.mock.calls.map(([scope]) => scope)).toEqual([null])
					expect(first).toHaveBeenCalledTimes(1)
					expect(second).toHaveBeenCalledTimes(1)
				} finally {
					warning.mockRestore()
					await f.close()
				}
			})
}
