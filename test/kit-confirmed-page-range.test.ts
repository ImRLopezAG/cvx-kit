// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	for (const changedArgs of [false, true])
		for (const answeredBefore of [false, true])
			test(`${sdk} changedArgs=${changedArgs} answeredBefore=${answeredBefore}: confirmed reopening retains saved page intervals through confirmation`, async () => {
				const net = nativeClient(sdk),
					adapter = memoryAdapter()
				let selected = 'A'
				const row = (id: string) => ({ _id: id })
				await adapter.write(
					'A',
					JSON.stringify([
						1,
						'A',
						'collection',
						'range:pages',
						'rows',
						1,
						'',
						JSON.stringify({ recordId: 'A' }),
						true,
					]),
					JSON.stringify({
						version: 2,
						pages: [
							{
								cursor: null,
								endCursor: 'next',
								rows: [row('one')],
								continueCursor: 'next',
								isDone: false,
							},
							{ cursor: 'next', rows: [row('two')], continueCursor: '', isDone: true },
						],
					}),
				)
				let release!: () => void,
					preparing = false
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				let blockReads = false,
					releaseRead!: () => void
				const readGate = new Promise<void>((resolve) => {
					releaseRead = resolve
				})
				const persistence = {
					...adapter,
					async read(scope: string, key: string) {
						if (blockReads && key.includes('range:pages')) await readGate
						return adapter.read(scope, key)
					},
				}
				const kit = createKit({
					client: net.client,
					adapter: persistence,
					scope: null,
					beforeScope: async (_, { confirmed }) => {
						if (confirmed) {
							preparing = true
							await gate
						}
					},
				})
				await kit.setScope('A')
				const identityRows = kit.collection({
					id: 'identity',
					query: makeFunctionReference<'query', {}, { _id: string }[]>('range:identity'),
				})
				void identityRows.preload().catch(() => {})
				await tick()
				net.open()
				net.client.setAuth(
					async () => 'token-A',
					() => {},
				)
				await tick()
				net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'viewer-A' }])
				await expect.poll(() => preparing).toBe(true)
				const rows = kit.collection({
					id: 'rows',
					query: makeFunctionReference<
						'query',
						{ recordId: string; paginationOpts: { cursor: string | null; numItems: number } },
						{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
					>('range:pages'),
					args: () => ({ recordId: selected }),
					pageSize: 1,
				})
				const off = rows.subscribeChanges(() => {})
				try {
					await expect.poll(() => rows.size).toBe(2)
					await tick()
					const answer = (add: ReturnType<typeof net.adds>[number]) => {
						const second = add.args[0].paginationOpts?.cursor === 'next'
						net.transition(add.queryId, 'success', {
							page: [row(second ? 'two' : 'one')],
							continueCursor: second ? '' : 'next',
							isDone: second,
						})
					}
					const ranges = net.adds().filter((add) => add.args[0].paginationOpts)
					for (const add of answeredBefore ? ranges : ranges.slice(-1)) answer(add)
					await expect.poll(() => preparing).toBe(true)
					await expect
						.poll(() => rows.utils.getState().status)
						.toBe(answeredBefore ? 'live' : 'historical')
					expect(rows.size).toBe(2)
					const frames: number[] = []
					const observer = rows.subscribeChanges(() => frames.push(rows.size))
					const before = net.adds().length
					blockReads = true
					if (changedArgs) selected = 'B'
					release()
					await kit.setScope('A')
					await tick()
					const replacement = net.adds().slice(before)
					if (changedArgs)
						expect
							.soft(
								replacement.every(
									(add) =>
										add.args[0].paginationOpts?.cursor === null &&
										add.args[0].paginationOpts?.endCursor === undefined,
								),
							)
							.toBe(true)
					for (const add of replacement) answer(add)
					for (let i = 0; i < 10; i++) await tick()
					expect(rows.toArray.map((value) => value._id)).toEqual(
						changedArgs ? ['one'] : ['one', 'two'],
					)
					if (!changedArgs) expect(frames.every((size) => size === 2)).toBe(true)
					observer.unsubscribe()
				} finally {
					releaseRead()
					release()
					off.unsubscribe()
					await kit.close()
					await net.client.close()
				}
			})
