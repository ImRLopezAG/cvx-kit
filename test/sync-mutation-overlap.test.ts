// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type PaginationResult } from 'convex/server'
import type { ConvexClient } from 'convex/browser'
import { convexTest } from 'convex-test'
import { createSync, type SyncPageFrame } from '../src/sync'
import { api, schema } from './fixture-sync/functions'
import { writeApi } from './fixture-sync/writes'
import { transport } from './fixture-sync/transport'

type Row = { _id: string; a: string; b: string }
const initial: Row = { _id: '1', a: 'base', b: 'base' }
const list = makeFunctionReference<'query', {}, Row[]>('overlap:rows')
const one = makeFunctionReference<'query', {}, Row | null>('overlap:rows')
const page = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	PaginationResult<Row>
>('overlap:rows')
const mutation = makeFunctionReference<'mutation', {}, string>('overlap:write')
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	return { promise, resolve, reject }
}
async function setup(
	kind: 'one' | 'list' | 'paginated',
	rows = [initial],
	scope: string = crypto.randomUUID(),
) {
	let server = structuredClone(rows)
	let deliver = () => {}
	const pending: ReturnType<typeof deferred<string>>[] = []
	const answer = () =>
		kind === 'one'
			? (server[0] ?? null)
			: kind === 'list'
				? server
				: {
						page: server,
						continueCursor: '',
						isDone: true,
					}
	const sync = createSync({
		scope,
		client: {
			onUpdate(_ref, _args, receive) {
				deliver = () => receive(structuredClone(answer()))
				queueMicrotask(deliver)
				const release = () => {}
				return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
			},
			// SAFETY: these controlled query refs return exactly the selected resource shape.
			query: (async () => structuredClone(answer())) as ConvexClient['query'],
			// SAFETY: the only mutation reference in this transport returns a string.
			mutation: (() => {
				const call = deferred<string>()
				pending.push(call)
				return call.promise
			}) as ConvexClient['mutation'],
		},
	})
	const source =
		kind === 'one' ? sync.one(one) : kind === 'list' ? sync.list(list) : sync.paginated(page)
	const hold = source.utils.retain()
	await source.utils.awaitSync()
	return {
		sync,
		source,
		pending,
		deliver: () => deliver(),
		// SAFETY: every resource selects Row or a page of Row; widening preserves the same collection object.
		target: source as { readonly id: string; readonly toArray: (Row | SyncPageFrame<Row>)[] },
		key: kind === 'one' ? 'singleton' : '1',
		rows: () => source.toArray.flatMap((row) => ('page' in row ? row.page : [row])),
		set: (rows: Row[]) => {
			server = structuredClone(rows)
		},
		close: async () => {
			hold()
			await sync.close()
		},
	}
}
const kinds = ['one', 'list', 'paginated'] as const
const pairs = [
	['patch', 'patch'],
	['insert', 'patch'],
	['patch', 'remove'],
	['remove', 'insert'],
] as const
for (const kind of kinds)
	for (const pair of pairs)
		for (const failure of ['A', 'B', 'both'] as const)
			for (const order of ['AB', 'BA'] as const)
				test(`${kind} ${pair.join('/')} ${failure} fails, completion ${order}`, async () => {
					const seed = pair[0] === 'insert' ? [] : [initial]
					const x = await setup(kind, seed)
					let server = structuredClone(seed)
					try {
						const promises = pair.map((op, index) =>
							x.sync
								.mutation(
									mutation,
									{},
									{
										optimistic: (edit) => {
											const a = index === 0 ? 'A' : 'B'
											if (op === 'patch') edit.patch(x.target, x.key, { a })
											else if (op === 'remove') edit.remove(x.target, x.key)
											else edit.insert(x.target, { ...initial, a })
										},
									},
								)
								.then(
									(value) => ({ value }),
									(error) => ({ error: String(error) }),
								),
						)
						expect(x.pending).toHaveLength(2)
						for (const label of order) {
							const index = label === 'A' ? 0 : 1
							if (failure === 'both' || failure === label)
								x.pending[index]!.reject(new Error(label + ' refused'))
							else {
								const op = pair[index]
								server =
									op === 'remove'
										? []
										: op === 'insert'
											? [{ ...initial, a: label }]
											: server.map((row) => ({ ...row, a: label }))
								x.set(server)
								x.pending[index]!.resolve(label)
							}
							await promises[index]
						}
						expect(await Promise.all(promises)).toEqual(
							['A', 'B'].map((label) =>
								failure === 'both' || failure === label
									? { error: 'Error: ' + label + ' refused' }
									: { value: label },
							),
						)
						expect(x.rows().map(({ _id, a, b }) => ({ _id, a, b }))).toEqual(server)
					} finally {
						await x.close()
					}
				})

for (const kind of kinds)
	test(`${kind} rollback rebases a surviving distinct-field patch without exposing failed fields`, async () => {
		const x = await setup(kind)
		try {
			const a = x.sync
				.mutation(mutation, {}, { optimistic: (e) => e.patch(x.target, x.key, { a: 'A' }) })
				.catch(String)
			const b = x.sync.mutation(
				mutation,
				{},
				{ optimistic: (e) => e.patch(x.target, x.key, { b: 'B' }) },
			)
			void b.catch(() => {})
			const seen: ReturnType<typeof x.rows>[] = []
			const observe: (callback: () => void) => { unsubscribe(): void } =
				x.source.subscribeChanges.bind(x.source)
			const observer = observe(() => seen.push(x.rows()))
			x.pending[0]!.reject(new Error('A refused'))
			await a
			expect(x.rows()).toMatchObject([{ a: 'base', b: 'B' }])
			expect(seen.every((rows) => rows[0]?.b === 'B')).toBe(true)
			x.set([{ ...initial, b: 'B' }])
			x.pending[1]!.resolve('B')
			expect(await b).toBe('B')
			observer.unsubscribe()
		} finally {
			await x.close()
		}
	})

for (const kind of kinds)
	for (const sameScope of [true, false])
		test(`${kind} rollback stays inside its session, same scope ${sameScope}`, async () => {
			const a = await setup(kind, [initial], 'session-A')
			const b = await setup(kind, [initial], sameScope ? 'session-A' : 'session-B')
			try {
				const pa = a.sync
					.mutation(mutation, {}, { optimistic: (e) => e.patch(a.target, a.key, { a: 'A' }) })
					.catch(String)
				const pb = b.sync.mutation(
					mutation,
					{},
					{ optimistic: (e) => e.patch(b.target, b.key, { a: 'B' }) },
				)
				void pb.catch(() => {})
				a.pending[0]!.reject(new Error('A refused'))
				await pa
				expect(b.rows()).toMatchObject([{ a: 'B' }])
				b.set([{ ...initial, a: 'B' }])
				b.pending[0]!.resolve('B')
				expect(await pb).toBe('B')
			} finally {
				await a.close()
				await b.close()
			}
		})

test('real Convex B commits and resolves after A fails without losing B proposal', async () => {
	const db = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': () => import('./fixture-sync/functions'),
		'./writes.ts': () => import('./fixture-sync/writes'),
	})
	const id = await db.run((ctx) =>
		ctx.db.insert('projects', { name: 'before', budget: 1, status: 'active' }),
	)
	const reader = db.withIdentity({ subject: 'Alice' })
	const net = transport(reader)
	const gates: ReturnType<typeof deferred<void>>[] = []
	// SAFETY: remove convex-test's callback overload, keeping validated public references.
	const execute = reader.mutation as ConvexClient['mutation']
	const sync = createSync({
		scope: 'real-overlap',
		client: {
			...net.client,
			// SAFETY: same validated query references without convex-test's callback overload.
			query: reader.query as ConvexClient['query'],
			mutation: (async (ref, args) => {
				const gate = deferred<void>()
				gates.push(gate)
				await gate.promise
				return execute(ref, args)
			}) satisfies ConvexClient['mutation'],
		},
	})
	const rows = sync.list(api.projects.list, { status: 'active' })
	const hold = rows.utils.retain()
	try {
		await rows.utils.awaitSync()
		const a = sync
			.mutation(
				writeApi.writes.rename,
				{ id, name: 'A', fail: true },
				{ optimistic: (e) => e.patch(rows, id, { name: 'A' }) },
			)
			.catch(String)
		const b = sync.mutation(
			writeApi.writes.rename,
			{ id, name: 'B' },
			{ optimistic: (e) => e.patch(rows, id, { name: 'B' }) },
		)
		void b.catch(() => {})
		gates[0]!.resolve()
		await a
		expect(rows.toArray[0]?.name).toBe('B')
		gates[1]!.resolve()
		expect(await b).toBe('B')
		expect((await reader.query(api.projects.byId, { id }))?.name).toBe('B')
		expect(rows.toArray[0]?.name).toBe('B')
	} finally {
		hold()
		await sync.close()
	}
})

test('server success with a never-arriving refresh keeps proposal and promise pending until close', async () => {
	const x = await setup('list')
	await x.close()
	const refresh = deferred<Row[]>()
	const sync = createSync({
		scope: 'pending-refresh',
		client: {
			onUpdate(_ref, _args, send) {
				queueMicrotask(() => send([initial]))
				const release = () => {}
				return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
			},
			// SAFETY: the only query here returns this row list.
			query: (() => refresh.promise) as ConvexClient['query'],
			// SAFETY: the only mutation here returns a string.
			mutation: (async () => 'committed') as ConvexClient['mutation'],
		},
	})
	const rows = sync.list(list)
	const hold = rows.utils.retain()
	await rows.utils.awaitSync()
	let settled = false
	const pending = sync
		.mutation(mutation, {}, { optimistic: (e) => e.patch(rows, '1', { a: 'proposal' }) })
		.finally(() => {
			settled = true
		})
	const rejected = expect(pending).rejects.toThrow('closed')
	await turn()
	expect(settled).toBe(false)
	expect(rows.toArray[0]?.a).toBe('proposal')
	await sync.close()
	await rejected
	hold()
	refresh.resolve([initial])
})

for (const kind of kinds)
	test(`${kind} a fresh server answer rebases fields beneath an unrelated pending proposal`, async () => {
		const x = await setup(kind)
		try {
			const pending = x.sync
				.mutation(mutation, {}, { optimistic: (e) => e.patch(x.target, x.key, { b: 'proposal' }) })
				.catch(String)
			x.set([{ ...initial, a: 'fresh-authority' }])
			x.deliver()
			await expect.poll(() => x.rows()[0]?.a).toBe('fresh-authority')
			expect(x.rows()[0]?.b).toBe('proposal')
			x.pending[0]!.reject(new Error('own failure'))
			await pending
			expect(x.rows()).toMatchObject([{ a: 'fresh-authority', b: 'base' }])
		} finally {
			await x.close()
		}
	})

for (const count of [3, 4])
	test(`connected ${count}-write rebase preserves issue order`, async () => {
		const calls: ReturnType<typeof deferred<string>>[] = []
		const sync = createSync({
			scope: crypto.randomUUID(),
			client: {
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([initial]))
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
				// SAFETY: both controlled query references return exactly these Row arrays.
				query: (async () => [initial]) as ConvexClient['query'],
				// SAFETY: the controlled mutation returns this deferred string.
				mutation: (() => {
					const call = deferred<string>()
					calls.push(call)
					return call.promise
				}) as ConvexClient['mutation'],
			},
		})
		const x = sync.list(list),
			y = sync.list(makeFunctionReference<'query', {}, Row[]>('overlap:other'))
		const releases = [x.utils.retain(), y.utils.retain()]
		await Promise.all([x.utils.awaitSync(), y.utils.awaitSync()])
		const promises = Array.from({ length: count }, (_, i) =>
			sync
				.mutation(
					mutation,
					{},
					{
						optimistic(edit) {
							if (i !== 1) edit.patch(x, '1', { a: String(i) })
							if (i !== 0) edit.patch(y, '1', { a: String(i) })
						},
					},
				)
				.catch((error) => error),
		)
		calls[1].reject(new Error('B failed'))
		await promises[1]
		const observed = [x.toArray[0].a, y.toArray[0].a]
		calls.forEach((call, i) => {
			if (i !== 1) call.reject(new Error('cleanup'))
		})
		await Promise.all(promises)
		releases.forEach((release) => release())
		await sync.close()
		expect(observed).toEqual([String(count - 1), String(count - 1)])
	})
