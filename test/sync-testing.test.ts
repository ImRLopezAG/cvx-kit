// @vitest-environment node
import { expect, expectTypeOf, test } from 'vite-plus/test'
import { makeFunctionReference, type PaginationResult } from 'convex/server'
import { testKit } from '../src/sync/testing'

type Task = { _id: string; title: string }
const list = makeFunctionReference<'query', { team: string }, Task[]>('tasks:list')
const one = makeFunctionReference<'query', { id: string }, Task | null>('tasks:one')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	PaginationResult<Task>
>('tasks:pages')
const rename = makeFunctionReference<'mutation', { id: string; title: string }, null>(
	'tasks:rename',
)
const rows = [
	{ _id: 'a', title: 'First' },
	{ _id: 'b', title: 'Second' },
]

test('loading fixtures withhold results until setQuery resolves real collection loading', async () => {
	const f = testKit({ queries: { list }, results: { list: testKit.loading } })
	const tasks = f.collection({ id: 'loading', query: list, args: { team: 'one' } })
	try {
		const synced = tasks.utils.awaitSync()
		await f.setQuery('list', testKit.loading)
		expect(tasks.utils.getState().status).toBe('loading')
		expect(tasks.toArray).toEqual([])
		await f.setQuery('list', rows)
		await synced
		expect(tasks.utils.getState().status).toBe('live')
		expect(tasks.toArray).toMatchObject(rows)
	} finally {
		await f.close()
	}
})

test('initial query errors and setQuery errors use the real collection error lifecycle', async () => {
	for (const initially of [true, false]) {
		const error = new Error('Query failure')
		const f = testKit({
			queries: { list },
			results: { list: initially ? testKit.error(error) : rows },
		})
		const tasks = f.collection({ id: 'errors', query: list, args: { team: 'one' } })
		try {
			if (initially) await expect(tasks.utils.awaitSync()).rejects.toThrow(error)
			else {
				await tasks.utils.awaitSync()
				await f.setQuery('list', testKit.error(error))
			}
			expect(tasks.utils.getState()).toMatchObject({ status: 'error', error })
			await expect(f.client.query(list, { team: 'one' })).rejects.toThrow(error)
		} finally {
			await f.close()
		}
	}
})

test.each([true, false])(
	'explicit confirmed=%s fixtures retain query errors',
	async (confirmed) => {
		const error = new Error('Confirmed fixture failure')
		const f = testKit({ confirmed, queries: { list }, results: { list: testKit.error(error) } })
		const tasks = f.collection({ id: 'confirmed-errors', query: list, args: { team: 'one' } })
		try {
			void tasks.preload().catch(() => {})
			if (!confirmed) await f.confirm()
			await expect.poll(() => tasks.utils.getState().status).toBe('error')
			expect(tasks.utils.getState().error).toBe(error)
			await expect(f.client.query(list, { team: 'one' })).rejects.toThrow(error)
		} finally {
			await f.close()
		}
	},
)

test('one-off reads wait through loading and reject when the test kit closes', async () => {
	const f = testKit({ queries: { list }, results: { list: testKit.loading } })
	try {
		const read = f.client.query(list, { team: 'one' })
		await f.setQuery('list', rows)
		expect(await read).toEqual(rows)
		await f.setQuery('list', testKit.loading)
		const pending = expect(f.client.query(list, { team: 'one' })).rejects.toThrow(
			'Test kit is closed',
		)
		await f.close()
		await pending
	} finally {
		await f.close()
	}
})

test('fixtures produce real collections and push query updates without a network client', async () => {
	const f = testKit({ queries: { list }, results: { list: rows } })
	const tasks = f.collection({ id: 'tasks', query: list, args: { team: 'one' } })
	try {
		await tasks.utils.awaitSync()
		expect(tasks.toArray).toMatchObject(rows)
		expect(tasks.utils.getState().status).toBe('live')
		await f.setQuery('list', [{ _id: 'a', title: 'Updated' }])
		await tasks.utils.awaitSync()
		expect(tasks.toArray).toMatchObject([{ _id: 'a', title: 'Updated' }])
		expectTypeOf(tasks.toArray).toMatchTypeOf<Task[]>()
	} finally {
		await f.close()
	}
})

test('one-row and null results use the collection lifecycle', async () => {
	const f = testKit({ queries: { one }, results: { one: rows[0] } })
	const task = f.collection({ id: 'one', query: one, args: { id: 'a' } })
	try {
		await task.utils.awaitSync()
		expect(task.toArray).toMatchObject([rows[0]])
		await f.setQuery('one', null)
		await task.utils.awaitSync()
		expect(task.toArray).toEqual([])
	} finally {
		await f.close()
	}
})

test('paginated fixtures receive real cursors and page sizes', async () => {
	const f = testKit({
		queries: { pages },
		results: {
			pages: ({ paginationOpts }) => {
				const start = Number(paginationOpts.cursor ?? 0)
				const end = start + paginationOpts.numItems
				return {
					page: rows.slice(start, end),
					isDone: end >= rows.length,
					continueCursor: String(end),
				}
			},
		},
	})
	const tasks = f.collection({ id: 'pages', query: pages, pageSize: 1 })
	try {
		await tasks.utils.awaitSync()
		expect(tasks.toArray).toMatchObject(rows.slice(0, 1))
		expect(tasks.utils.getState().hasMore).toBe(true)
		await tasks.loadMore()
		expect(tasks.toArray).toMatchObject(rows)
		expect(tasks.utils.getState().hasMore).toBe(false)
	} finally {
		await f.close()
	}
})

test('mutation handlers are typed, recorded and confirm through genuine kit writes', async () => {
	const f = testKit({
		queries: { list },
		results: { list: rows },
		mutations: { rename },
		handlers: {
			rename: async ({ id, title }): Promise<null> => {
				expectTypeOf(id).toEqualTypeOf<string>()
				expect(title).toBe('Renamed')
				await f.setQuery(
					'list',
					rows.map((row) => (row._id === id ? { ...row, title } : row)),
				)
				return null
			},
		},
	})
	const tasks = f.collection({
		id: 'tasks',
		query: list,
		args: { team: 'one' },
		mutations: { rename },
	})
	try {
		await tasks.utils.awaitSync()
		expect(await tasks.mutations.rename({ id: 'a', title: 'Renamed' })).toBeNull()
		expect(tasks.get('a')?.title).toBe('Renamed')
		expect(f.mutationCalls('rename')).toEqual([{ id: 'a', title: 'Renamed' }])
		expectTypeOf(f.mutationCalls('rename')).toEqualTypeOf<{ id: string; title: string }[]>()
		const calls = f.mutationCalls('rename')
		calls[0].title = 'Changed externally'
		expect(f.mutationCalls('rename')[0].title).toBe('Renamed')
	} finally {
		await f.close()
	}
})

test.each([false, true])(
	'fresh unconfirmed fixtures auth=%s queue predictions without invoking mutation handlers',
	async (auth) => {
		const options = {
			confirmed: false,
			auth,
			queries: { list },
			results: { list: rows },
			mutations: { rename },
			handlers: { rename: () => null },
		}
		const f = testKit(options)
		const tasks = f.collection({
			id: 'unconfirmed',
			query: list,
			args: { team: 'one' },
			mutations: {
				rename: {
					mutation: rename,
					optimistic: (args, tx) => tx.insert({ _id: args.id, title: args.title }),
				},
			},
		})
		let outcome = 'pending'
		try {
			void tasks.mutations.rename({ id: 'new', title: 'Offline edit' }).then(
				() => {
					outcome = 'success'
				},
				() => {
					outcome = 'error'
				},
			)
			await tasks.utils.flushWrites()
			expect(f.mutationCalls('rename')).toEqual([])
			expect(tasks.utils.getWriteState()).toMatchObject({
				online: false,
				pendingCount: 1,
				held: false,
			})
			expect(tasks.get('new')?.title).toBe('Offline edit')
			expect(outcome).toBe('pending')
			await f.confirm()
			await tasks.utils.flushWrites()
			await expect.poll(() => outcome).toBe('success')
			expect(f.mutationCalls('rename')).toEqual([{ id: 'new', title: 'Offline edit' }])
		} finally {
			await f.close()
		}
	},
)

test('unregistered queries and mutations fail explicitly', async () => {
	const f = testKit({ queries: { list }, results: { list: rows }, mutations: { rename } })
	try {
		await expect(f.client.query(one, { id: 'a' })).rejects.toThrow('No query fixture for tasks:one')
		await expect(f.client.mutation(rename, { id: 'a', title: 'New' })).rejects.toThrow(
			'No mutation fixture for tasks:rename',
		)
		expect(f.mutationCalls('rename')).toHaveLength(1)
	} finally {
		await f.close()
	}
})

test('separate helpers keep fixture rows and memory storage isolated', async () => {
	const a = testKit({ queries: { list }, results: { list: rows } })
	const b = testKit({ queries: { list }, results: { list: [] } })
	try {
		await a.setQuery('list', [])
		expect(await b.client.query(list, { team: 'one' })).toEqual([])
		expect(a.adapter).not.toBe(b.adapter)
	} finally {
		await Promise.all([a.close(), b.close()])
	}
})

test('argument-dependent fixtures return isolated rows and handler rejections are recorded', async () => {
	const f = testKit({
		queries: { one },
		results: { one: ({ id }) => rows.find((row) => row._id === id) ?? null },
		mutations: { rename },
		handlers: {
			rename: () => {
				throw new Error('Rejected fixture')
			},
		},
	})
	try {
		const result = await f.client.query(one, { id: 'a' })
		result!.title = 'External mutation'
		expect(await f.client.query(one, { id: 'a' })).toEqual(rows[0])
		expect(await f.client.query(one, { id: 'missing' })).toBeNull()
		await expect(f.client.mutation(rename, { id: 'a', title: 'New' })).rejects.toThrow(
			'Rejected fixture',
		)
		expect(f.mutationCalls('rename')).toEqual([{ id: 'a', title: 'New' }])
	} finally {
		await f.close()
	}
	await expect(f.client.query(one, { id: 'a' })).rejects.toThrow('Test kit is closed')
	await expect(f.setQuery('one', null)).rejects.toThrow('Test kit is closed')
})

// Compile-only checks: function refs remain the source of argument and result types.
function fixtureTypes() {
	testKit({
		queries: { list },
		results: {
			// @ts-expect-error List fixtures must return the query's row type.
			list: [{ _id: 'a', title: 123 }],
		},
	})
	const f = testKit({ queries: { list }, results: { list: rows }, mutations: { rename } })
	// @ts-expect-error Updated fixtures preserve the query return type.
	void f.setQuery('list', null)
	// @ts-expect-error Error-like data must use the explicit fixture constructor.
	void f.setQuery('list', { cause: new Error('not a fixture') })
	void f.setQuery('list', ({ team }) => {
		expectTypeOf(team).toEqualTypeOf<string>()
		return rows
	})
	// @ts-expect-error The mutation alias must be registered.
	f.mutationCalls('missing')
	// @ts-expect-error Function arguments are inferred from the ref.
	void f.client.mutation(rename, { id: 123, title: 'New' })
}
void fixtureTypes

test('pending after a scoped fixture never republishes the previous viewer', async () => {
	const f = testKit({ scope: 'a', queries: { list }, results: { list: rows } })
	const tasks = f.collection({ id: 'scope-gate', query: list, args: { team: 'one' } })
	try {
		await tasks.utils.awaitSync()
		await f.setScope(null)
		await f.setQuery('list', [{ _id: 'a', title: 'Old viewer cache' }])
		expect(tasks.toArray).toEqual([])
		expect(tasks.utils.getState().status).not.toBe('live')
		await f.setQuery('list', [{ _id: 'b', title: 'Next viewer' }])
		await f.setScope('b')
		await tasks.utils.awaitSync()
		expect(tasks.toArray).toMatchObject([{ _id: 'b', title: 'Next viewer' }])
	} finally {
		await f.close()
	}
})
