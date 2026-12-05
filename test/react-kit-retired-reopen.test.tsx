// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { useLiveQuery } from '@tanstack/react-db'
import { ConvexProviderWithAuth } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { expect, test } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit, memoryAdapter, openedScopeRegistry, ScopeRetiredError } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

type Row = { _id: string }
const arrayQuery = makeFunctionReference<'query', {}, Row[]>('retiredReopen:rows')
const pageQuery = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('retiredReopen:pages')
const write = makeFunctionReference<'mutation', {}, null>('retiredReopen:write')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function fixture(sdk: 'simple' | 'react', paginated: boolean) {
	const raw = memoryAdapter()
	const registries: ReturnType<typeof openedScopeRegistry>[] = []
	async function load(
		scope: string,
		id: string,
		activate = true,
		retired = false,
		retireWith?: string,
	) {
		if (retired) expect(await raw.pending(scope)).toContain(null)
		const registry = openedScopeRegistry({ adapter: raw, deployment: 'retired-reopen' })
		registries.push(registry)
		const net = nativeClient(sdk)
		const calls: boolean[] = []
		const confirmedScopes: string[] = []
		const errors: unknown[] = []
		const reportAfterConfirmed: boolean[] = []
		const beforeActivation: string[][] = []
		const liveFrames: string[][] = []
		const renderedLiveFrames: string[][] = []
		let activated = false
		let opened = false
		let rows!: ReturnType<typeof declareRows>
		const capture = () => {
			if (rows.utils.getState().status === 'live')
				liveFrames.push(rows.toArray.map((row) => row._id))
			if (!activated) {
				beforeActivation.push(rows.toArray.map((row) => row._id))
				if (retired) expect(rows.utils.getWriteState().canDeliver).toBe(false)
			}
		}
		const kit = createKit({
			client: net.client,
			adapter: registry.adapter,
			scope: null,
			beforeScope: async (next, { confirmed }) => {
				calls.push(confirmed)
				if (!confirmed) return
				capture()
				if (retired) expect(await raw.entries(next)).toEqual([])
				const result = await registry.purgeOtherScopes({ keep: next })
				expect(result.superseded).toEqual([])
				if (activate) {
					await registry.activate(next)
					capture()
					activated = true
				}
				confirmedScopes.push(next)
			},
		})
		function declareRows() {
			return paginated
				? kit.collection({ id: 'rows', query: pageQuery, pageSize: 2, mutations: { write } })
				: kit.collection({ id: 'rows', query: arrayQuery, mutations: { write } })
		}
		// Accord requests its saved scope once at module startup, before React mounts.
		// Observe the first open's rejection without retrying or driving recovery.
		void kit.setScope(scope).catch(() => {})
		rows = declareRows()
		const subscription = rows.subscribeChanges(capture)
		const offState = rows.utils.subscribeState(capture)
		const root = createRoot(document.createElement('div'))
		// SAFETY: the simple SDK's public auth methods satisfy the provider's auth contract;
		// the other branch is the real ConvexReactClient constructed by nativeClient.
		const client =
			sdk === 'simple'
				? {
						setAuth: net.client.setAuth.bind(net.client),
						clearAuth: () => net.client.setAuth(async () => null),
					}
				: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
		const fetchAccessToken = async () => `token-${scope}`
		const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
		const render = (next: string) =>
			createElement(
				ConvexProviderWithAuth,
				{ client, useAuth },
				createElement(KitScope, {
					kit,
					scope: next,
					identity: scope,
					onError: (cause) => {
						errors.push(cause)
						reportAfterConfirmed.push(calls.includes(true))
					},
				}),
				createElement(Screen),
			)
		function Screen() {
			const result = useLiveQuery({ query: (q) => q.from({ row: rows }) })
			const state = useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
			useSyncExternalStore(rows.utils.subscribeWrites, rows.utils.getWriteState)
			if (state.status === 'live') renderedLiveFrames.push(result.data.map((row) => row._id))
			return null
		}
		try {
			await act(async () => {
				// Commit the loading provider before the async durable ACTIVE check settles.
				flushSync(() => root.render(render(scope)))
				await pause()
			})
			capture()
			if (retired) expect(beforeActivation.every((snapshot) => snapshot.length === 0)).toBe(true)
			net.open()
			opened = true
			await expect.poll(() => net.adds().length, { timeout: 1500 }).toBeGreaterThan(0)
			await act(async () => {
				net.transition(
					net.adds().at(-1)!.queryId,
					'success',
					paginated ? { page: [{ _id: id }], continueCursor: '', isDone: true } : [{ _id: id }],
				)
				await pause()
			})
			await expect.poll(() => calls.includes(true), { timeout: 1500 }).toBe(true)
			if (activate) {
				await expect
					.poll(
						() => ({
							ids: rows.toArray.map((row) => row._id),
							status: rows.utils.getState().status,
							canDeliver: rows.utils.getWriteState().canDeliver,
						}),
						{ timeout: 2000 },
					)
					.toEqual({ ids: [id], status: 'live', canDeliver: true })
				expect(errors).toHaveLength(0)
				capture()
				expect(liveFrames.length).toBeGreaterThan(0)
				expect(liveFrames.every((frame) => frame.length > 0)).toBe(true)
				expect(renderedLiveFrames.every((frame) => frame.length > 0)).toBe(true)
				if (retireWith) {
					// Grants change in the same page without changing the authenticated viewer.
					await act(async () => {
						root.render(render(retireWith))
						await pause()
					})
					await expect.poll(() => confirmedScopes).toContain(retireWith)
					await expect.poll(() => raw.pending(scope)).toContain(null)
					expect(errors).toHaveLength(0)
				}
			} else {
				await expect.poll(() => errors.length, { timeout: 1500 }).toBe(1)
				// Let provider effects and the preparation rejection settle before counting reports.
				await act(async () => {
					await pause()
					await pause()
				})
				expect(errors).toHaveLength(1)
				expect(errors[0]).toBeInstanceOf(ScopeRetiredError)
				expect(reportAfterConfirmed).toEqual([true])
				expect(rows.toArray).toEqual([])
				expect(rows.utils.getState().status).not.toBe('live')
				expect(rows.utils.getWriteState().canDeliver).toBe(false)
			}
			if (retired) expect(beforeActivation.every((snapshot) => snapshot.length === 0)).toBe(true)
		} finally {
			if (!opened) net.open()
			await act(async () => {
				root.unmount()
				await pause()
			})
			subscription.unsubscribe()
			offState()
			await kit.close().catch(() => {})
			await net.client.close()
		}
	}
	return {
		load,
		close: () => {
			for (const registry of registries) registry.close()
		},
	}
}

// Healing is engine and KitScope state; provider auth on both SDKs is covered in
// react-kit-async-confirmation, so these run on the React SDK only.
for (const sdk of ['react'] as const)
	for (const paginated of [false, true])
		for (const scenario of ['grant partition', 'sign-in'] as const) {
			const other = scenario === 'grant partition' ? 'A-prime' : 'B'
			test(`${sdk} ${paginated ? 'pages' : 'arrays'} ${scenario}: retired A heals on three fresh provider loads`, async () => {
				const f = fixture(sdk, paginated)
				try {
					await f.load('A', 'old-A')
					for (let load = 1; load <= 3; load++) {
						if (scenario === 'grant partition') await f.load('A', 'old-A', true, false, other)
						else await f.load(other, `private-${other}`)
						await f.load('A', `current-A-${load}`, true, true)
					}
				} finally {
					f.close()
				}
			}, 15_000)
		}

for (const sdk of ['react'] as const)
	for (const paginated of [false, true])
		test(`${sdk} ${paginated ? 'pages' : 'arrays'} retired A without activation stays hidden and reports once after confirmed preparation`, async () => {
			const f = fixture(sdk, paginated)
			try {
				await f.load('A', 'old-A')
				await f.load('B', 'private-B')
				await f.load('A', 'unactivated-A', false, true)
			} finally {
				f.close()
			}
		}, 10_000)
