import { expect, test } from 'vite-plus/test'
import { harness, managed, seed, cursor } from './fixture-querying/scalar'
import { createQueryEngine, CursorError } from '../src/querying'

test('sync checkpoint: sealed boundaries are stable and bounded children preserve all rows', async () => {
	const f = harness()
	await seed(f, 6)
	const limited = createQueryEngine({
		schema: f.schema,
		relations: f.relations,
		cursor,
		budgets: { readOperations: 3 },
	})
	await f.t.run(async ({ db }) => {
		const ctx = managed(db)
		const first = await limited(ctx).tasks.paginate({ cursor: null, numItems: 10 })
		expect(first.pageStatus).toBe('SplitRequired')
		expect(first.splitCursor).toBeTruthy()
		expect((await limited(ctx).tasks.paginate({ cursor: null, numItems: 10 })).continueCursor).toBe(
			first.continueCursor,
		)
		const q = f.querying(ctx).tasks
		const left = await q.paginate({ cursor: null, endCursor: first.splitCursor, numItems: 1 })
		const right = await q.paginate({
			cursor: first.splitCursor!,
			endCursor: first.continueCursor,
			numItems: 1,
		})
		expect([...left.page, ...right.page]).toEqual(first.page)
		const tail = await q.paginate({ cursor: first.continueCursor, numItems: 10 })
		expect(tail.isDone).toBe(true)
		expect(tail.continueCursor).toMatch(/^pc\.2\./)
		for (const token of ['pre-rc5', first.continueCursor]) {
			const other = managed(db, {}, 'allow', {
				mode: 'authenticated',
				principal: 'other',
				tenant: 'one',
				organization: 'one',
				role: 'reader',
			})
			await expect(
				f.querying(other).tasks.paginate({ cursor: token, numItems: 1 }),
			).rejects.toThrow(CursorError)
		}
	})
})
