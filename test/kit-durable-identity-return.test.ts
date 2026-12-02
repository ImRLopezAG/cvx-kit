// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, openedScopeRegistry } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('identityReturn:rows')
const write = makeFunctionReference<'mutation', {}, null>('identityReturn:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
type CallerOutcome = string | Error
for (const sdk of ['simple', 'react'] as const)
	for (const registryEnabled of [false, true])
		for (const path of [['B'], [null], [null, 'B']] as const)
			test(`${sdk} durable A returns through ${JSON.stringify(path)} registry=${registryEnabled}`, async () => {
				const net = nativeClient(sdk),
					raw = memoryAdapter()
				const registry = openedScopeRegistry({ adapter: raw, deployment: 'identity-return' })
				const kit = createKit({
					client: net.client,
					adapter: registryEnabled ? registry.adapter : raw,
					scope: 'A',
				})
				const rows = kit.collection({ id: 'rows', query, mutations: { write } })
				let outcome: CallerOutcome = 'pending'
				const answer = () => net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
				try {
					void rows.preload().catch(() => {})
					net.client.setAuth(
						async () => 'A-first',
						() => {},
					)
					net.open()
					await expect.poll(() => net.adds().length).toBeGreaterThan(0)
					await tick()
					answer()
					await rows.utils.awaitSync()
					net.disconnect()
					const reply = rows.mutations.write()
					void reply.then(
						() => {
							outcome = 'resolved'
						},
						(error) => {
							outcome = error.code ?? String(error)
						},
					)
					await reply.stored
					expect(await raw.outbox!('A', (state) => state.entries.length)).toBe(1)
					for (const scope of path) {
						await kit.setScope(null)
						if ('clearAuth' in net.client) net.client.clearAuth()
						else
							net.client.setAuth(
								async () => null,
								() => {},
							)
						await tick()
						if (scope) {
							net.client.setAuth(
								async () => `token-${scope}`,
								() => {},
							)
							await tick()
							if (registryEnabled) {
								await registry.purgeOtherScopes({ keep: scope })
								await registry.activate(scope)
							}
							await kit.setScope(scope)
						}
						expect(net.mutations()).toHaveLength(0)
					}
					await kit.setScope(null)
					net.client.setAuth(
						async () => 'A-returned',
						() => {},
					)
					await tick()
					const purged = registryEnabled && path.some((scope) => scope === 'B')
					if (purged) await registry.activate('A')
					await kit.setScope('A')
					await net.reconnect()
					await tick()
					answer()
					if (purged) {
						await expect.poll(() => outcome).toBe('SCOPE_RETIRED')
						expect(net.mutations()).toHaveLength(0)
					} else {
						await expect.poll(() => net.mutations().length).toBe(1)
						expect(outcome).toBe('pending')
						net.resolveMutation()
						answer()
						await reply
						expect(outcome).toBe('resolved')
						expect(net.mutations()).toHaveLength(1)
						await expect.poll(() => raw.outbox!('A', (state) => state.entries)).toEqual([])
					}
				} finally {
					await kit.close().catch(() => {})
					await net.client.close()
					registry.close()
				}
			}, 10000)
