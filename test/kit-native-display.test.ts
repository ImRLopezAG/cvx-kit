// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import type { KitEditor } from '../src/sync/collection'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.
const query = makeFunctionReference<'query', {}, { _id: string; text: string }[]>('display:list')
const lateQuery = makeFunctionReference<'query', {}, { _id: string; text: string }[]>(
	'display:late',
)
const otherQuery = makeFunctionReference<'query', {}, { _id: string; text: string }[]>(
	'display:other',
)
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string; text: string }[]; continueCursor: string; isDone: boolean }
>('display:pages')
const mutation = makeFunctionReference<'mutation', {}, null>('display:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const sdk of ['simple', 'react'] as const)
	for (const owner of ['this-kit', 'other-kit-collection', 'native'] as const)
		for (const paginated of owner === 'native' ? [false, true] : [false])
			test(`${sdk} ${owner} ${paginated ? 'pages' : 'list'} publishes peer and first rows during mutation flight`, async () => {
				const net = nativeClient(sdk),
					adapter = memoryAdapter()
				const kit = createKit({ auth: false, client: net.client, adapter, scope: 'initial' })
				const writes = {
					write: {
						mutation,
						optimistic: (_args: {}, tx: KitEditor<{ _id: string; text: string }>) =>
							tx.update('row', (row) => {
								row.text = 'kit-optimistic'
							}),
					},
				}
				const rows = paginated
					? kit.collection({ id: 'rows', query: pages, pageSize: 2, mutations: writes })
					: kit.collection({ id: 'rows', query, mutations: writes })
				const other = kit.collection({ id: 'other', query: otherQuery, mutations: writes })
				const value = (text: string, peer = false) => {
					const data = [{ _id: 'row', text }, ...(peer ? [{ _id: 'peer', text: 'peer' }] : [])]
					return paginated ? { page: data, continueCursor: '', isDone: true } : data
				}
				try {
					const ready = rows.preload(),
						otherReady = other.preload()
					net.open()
					net.transition(net.adds()[0]!.queryId, 'success', value('base'))
					net.transition(net.adds()[1]!.queryId, 'success', [{ _id: 'row', text: 'other' }])
					await Promise.all([ready, otherReady])
					await kit.setScope('confirmed-replacement')
					// A page range is reconstructed at a switch; answer that range before the mutation.
					if (paginated)
						net.transition(
							net.adds().findLast((add) => add.args[0]?.paginationOpts)!.queryId,
							'success',
							value('base'),
						)
					await Promise.all([rows.utils.awaitSync(), other.utils.awaitSync()])
					if (owner === 'native') void net.client.mutation(mutation, {}).catch(() => {})
					else if (owner === 'other-kit-collection') void other.mutations.write().catch(() => {})
					else void rows.mutations.write().catch(() => {})
					await expect.poll(() => net.mutations().length).toBe(1)
					if (owner === 'this-kit')
						expect.soft(rows.toArray.find((row) => row._id === 'row')?.text).toBe('kit-optimistic')
					const id = paginated
						? net.adds().findLast((add) => add.args[0]?.paginationOpts)!.queryId
						: net.adds()[0]!.queryId
					net.transition(id, 'success', value('remote', true))
					await tick()
					expect.soft(rows.toArray.find((row) => row._id === 'peer')?.text).toBe('peer')
					expect
						.soft(rows.toArray.find((row) => row._id === 'row')?.text)
						.toBe(owner === 'this-kit' ? 'kit-optimistic' : 'remote')
					const late = kit.collection({ id: 'late', query: lateQuery })
					void late.preload().catch(() => {})
					await tick()
					net.transition(net.adds().at(-1)!.queryId, 'success', [
						{ _id: 'late', text: 'first-answer' },
					])
					await tick()
					expect.soft(late.toArray.map((row) => row.text)).toEqual(['first-answer'])
					expect.soft(late.utils.getState().status).toBe('live')
					// The native request remains unanswered for three seconds; display does not wait for it.
					if (owner === 'native') await new Promise((resolve) => setTimeout(resolve, 3000))
					expect(net.client.connectionState().hasInflightRequests).toBe(true)
					expect.soft(rows.toArray.some((row) => row._id === 'peer')).toBe(true)
					expect(
						JSON.stringify(
							await Promise.all(
								(await adapter.entries('confirmed-replacement')).map((entry) =>
									adapter.read('confirmed-replacement', entry.key),
								),
							),
						),
					).not.toContain('remote')
					net.rejectMutation()
					await tick()
				} finally {
					await kit.close()
					await net.client.close()
				}
			})
