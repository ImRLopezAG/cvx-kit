// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.

const query = makeFunctionReference<'query', { name: string }, { _id: string }[]>(
	'declaration:rows',
)
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} declarations validate installed arguments before refresh and after reopen`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({
			auth: false,
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'one',
		})
		let name = 'A'
		const rows = kit.collection({ id: 'rows', query, args: () => ({ name }) })
		const declare = (name: string) => kit.collection({ id: 'rows', query, args: { name } })
		try {
			rows.startSyncImmediate()
			net.open()
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'A' }])
			await rows.utils.awaitSync()
			name = 'B'
			expect(() => declare('B')).toThrow('different query arguments')
			expect(declare('A')).toBe(rows)
			expect(rows.toArray.map((row) => row._id)).toEqual(['A'])
			expect(net.adds().map((add) => add.args)).toEqual([[{ name: 'A' }]])
			const refreshed = rows.utils.refresh()
			await expect.poll(() => net.adds().at(-1)!.args).toEqual([{ name: 'B' }])
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'B' }])
			await refreshed
			expect(declare('B')).toBe(rows)
			expect(() => declare('A')).toThrow('different query arguments')
			expect(rows.toArray.map((row) => row._id)).toEqual(['B'])
			name = 'C'
			const switched = kit.setScope('two')
			expect(() => declare('C')).toThrow('different query arguments')
			expect(declare('B')).toBe(rows)
			await switched
			await expect.poll(() => net.adds().at(-1)!.args).toEqual([{ name: 'C' }])
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'C' }])
			await rows.utils.awaitSync()
			expect(declare('C')).toBe(rows)
			expect(() => declare('B')).toThrow('different query arguments')
			expect(rows.toArray.map((row) => row._id)).toEqual(['C'])
		} finally {
			await kit.close()
			await net.client.close()
		}
	})
