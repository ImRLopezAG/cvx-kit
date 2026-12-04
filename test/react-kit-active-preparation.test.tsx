// @vitest-environment jsdom
import { act, createElement as h, useMemo, Fragment, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ConvexProviderWithAuth } from 'convex/react'
import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { expect, test } from 'vite-plus/test'
import { KitScope } from '../src/react'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const list = makeFunctionReference<'query', {}, { _id: string; text: string }[]>(
	'activePreparation:list',
)
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string; text: string }[]; continueCursor: string; isDone: boolean }
>('activePreparation:pages')
const write = makeFunctionReference<'mutation', { text: string }, null>('activePreparation:write')
const sentinel = makeFunctionReference<'query', {}, { _id: string; text: string }[]>(
	'activePreparation:warm',
)
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

for (const sdk of ['simple', 'react'] as const)
	for (const retired of [false, true])
		for (const attached of [false, true])
			for (const paginated of [false, true])
				for (const end of ['activate', 'reject', 'reload', 'leave'] as const)
					test(`${sdk} ${retired ? 'retired' : 'ACTIVE'} ${attached ? 'attached' : 'lazy'} ${paginated ? 'pages' : 'arrays'} router null scope display during preparation while preparation ${end}`, async () => {
						const net = nativeClient(sdk),
							raw = memoryAdapter()
						const warm = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'warm' })
						const warmRows = warm.collection({ id: 'warm', query: sentinel })
						void warmRows.preload().catch(() => {})
						net.client.setAuth(
							async () => 'token-A',
							() => {},
						)
						net.open()
						await expect.poll(() => net.adds().length).toBeGreaterThan(0)
						net.transition(net.adds().at(-1)!.queryId, 'success', [])
						await tick()
						const registry = openedScopeRegistry({ adapter: raw, deployment: 'active-preparation' })
						const name = paginated ? 'activePreparation:pages' : 'activePreparation:list'
						const saved = [{ _id: 'one', text: 'saved' }]
						await raw.write(
							'A',
							JSON.stringify([
								1,
								'A',
								'collection',
								name,
								'rows',
								paginated ? 2 : null,
								'',
								'{}',
								true,
							]),
							JSON.stringify(
								paginated
									? {
											version: 2,
											pages: [{ cursor: null, rows: saved, continueCursor: '', isDone: true }],
										}
									: saved,
							),
						)
						if (retired) {
							await registry.register('A')
							await registry.purgeOtherScopes({ keep: 'other' })
							expect(await raw.pending('A')).toContain(null)
						}
						let release!: () => void,
							reject!: (error: Error) => void,
							preparing = false
						const gate = new Promise<void>((yes, no) => {
							release = yes
							reject = no
						})
						const errors: unknown[] = []
						const kit = createKit({
							client: net.client,
							adapter: registry.adapter,
							scope: null,
							beforeScope: async (scope, { confirmed }) => {
								if (!confirmed) return
								preparing = true
								await gate
								await registry.purgeOtherScopes({ keep: scope })
								await registry.activate(scope)
							},
						})
						function declare() {
							const mutations = {
								save: {
									mutation: write,
									optimistic: (
										args: { text: string },
										tx: { update(id: string, change: (row: { text: string }) => void): void },
									) =>
										tx.update('one', (row) => {
											row.text = args.text
										}),
								},
							}
							return paginated
								? kit.collection({ id: 'rows', query: pages, pageSize: 2, mutations })
								: kit.collection({ id: 'rows', query: list, mutations })
						}
						if (attached) await kit.setScope(null)
						let rows!: ReturnType<typeof declare>,
							projected: string[] = [],
							opened = false
						function Panel() {
							if (!opened) {
								opened = true
								void kit.setScope('A').catch(() => {})
							}
							rows = useMemo(declare, [])
							const result = useLiveQuery({ query: (q) => q.from({ row: rows }) })
							projected = result.data?.map((row) => row.text) ?? []
							return null
						}
						// SAFETY: the fixture constructs ConvexReactClient for the react branch.
						const client =
							sdk === 'simple'
								? {
										setAuth: net.client.setAuth.bind(net.client),
										clearAuth: () => net.client.setAuth(async () => null),
									}
								: (net.client as ComponentProps<typeof ConvexProviderWithAuth>['client'])
						const fetchAccessToken = async () => 'token-A'
						const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken })
						const root = createRoot(document.createElement('div'))
						const render = (key: number) =>
							h(
								ConvexProviderWithAuth,
								{ client, useAuth },
								h(
									Fragment,
									{ key },
									h(KitScope, {
										kit,
										scope: 'A',
										identity: 'A',
										onError: (cause) => errors.push(cause),
									}),
									h(Panel),
								),
							)
						let caller = 'pending',
							stored = 'pending'
						try {
							await act(async () => {
								flushSync(() => root.render(render(1)))
								await tick()
							})
							// Same-commit shell remount, as in the router shell. The kit itself survives.
							await act(async () => {
								flushSync(() => root.render(render(2)))
								await tick()
							})
							await expect.poll(() => net.adds().length).toBeGreaterThan(0)
							await act(async () => {
								net.transition(net.adds()[0].queryId, 'success', [])
								await tick()
							})
							await expect.poll(() => preparing).toBe(true)
							await expect
								.poll(() => rows.toArray.map((row) => row.text))
								.toEqual(retired ? [] : ['saved'])
							await act(async () => {
								net.transition(
									net.adds().at(-1)!.queryId,
									'success',
									paginated
										? { page: [{ _id: 'one', text: 'server' }], continueCursor: '', isDone: true }
										: [{ _id: 'one', text: 'server' }],
								)
								await tick()
							})
							await expect.poll(() => preparing).toBe(true)
							await expect
								.poll(() => ({
									rows: rows.toArray.map((row) => row.text),
									status: rows.utils.getState().status,
									pause: rows.utils.getWriteState().pauseReason,
								}))
								.toEqual(
									retired
										? { rows: [], status: 'loading', pause: 'preparing' }
										: { rows: ['server'], status: 'live', pause: 'preparing' },
								)
							await expect.poll(() => projected).toEqual(retired ? [] : ['server'])
							const reply = rows.mutations.save({ text: 'predicted' })
							void reply.then(
								() => {
									caller = 'resolved'
								},
								(error) => {
									caller = error.code
								},
							)
							void reply.stored.then(
								() => {
									stored = 'resolved'
								},
								(error) => {
									stored = error.code
								},
							)
							await act(async () => {
								await tick()
							})
							expect(rows.toArray.map((row) => row.text)).toEqual(retired ? [] : ['predicted'])
							expect(projected).toEqual(retired ? [] : ['predicted'])
							expect(caller).toBe('pending')
							expect(stored).toBe('pending')
							expect(await raw.outbox!('A', (state) => state.entries)).toEqual([])
							expect(net.mutations()).toHaveLength(0)
							if (end === 'activate') {
								release()
								await reply.stored
								expect(stored).toBe('resolved')
								await expect.poll(() => net.mutations().length).toBe(1)
								net.resolveMutation()
								await act(async () => {
									net.transition(
										net.adds().at(-1)!.queryId,
										'success',
										paginated
											? {
													page: [{ _id: 'one', text: 'predicted' }],
													continueCursor: '',
													isDone: true,
												}
											: [{ _id: 'one', text: 'predicted' }],
									)
									await tick()
								})
								await reply
								expect(net.mutations()).toHaveLength(1)
								expect(errors).toEqual([])
							} else {
								if (end === 'reject') reject(new Error('host refused'))
								else if (end === 'leave') await kit.setScope(null)
								else await kit.close()
								await expect
									.poll(() => stored)
									.toBe(
										end === 'reject'
											? 'SCOPE_PREPARATION_FAILED'
											: end === 'leave'
												? 'SCOPE_RETIRED'
												: 'KIT_SCOPE_UNAVAILABLE',
									)
								expect(caller).toBe(stored)
								expect(await raw.outbox!('A', (state) => state.entries)).toEqual([])
								expect(net.mutations()).toHaveLength(0)
								expect(rows.toArray).toEqual([])
								if (end === 'reject') await expect.poll(() => errors.length).toBe(1)
								else expect(errors).toEqual([])
							}
						} finally {
							release()
							await act(async () => {
								root.unmount()
								await tick()
							})
							await kit.close().catch(() => {})
							await warm.close().catch(() => {})
							await net.client.close()
							registry.close()
						}
					})
