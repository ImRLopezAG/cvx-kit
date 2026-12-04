// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProvider, ConvexReactClient, usePaginatedQuery } from 'convex/react'
import {
	defineSchema,
	makeFunctionReference,
	type PaginationOptions,
	type DataModelFromSchemaDefinition,
} from 'convex/server'
import { convexToJson } from 'convex/values'
import { defineTestApp } from 'convex-test'
import { expect, test } from 'vite-plus/test'
import { k } from '../src/k'
import { createQueryEngine } from '../src/querying'
import { defineRelations } from '../src/relations'
import { kTable, convexPaginationOptions } from '../src/table'
import { usePaginatedList } from '../src/react'
import { cursor, managed } from './fixture-querying/scalar'

function fixture() {
	const items = kTable(
		'items',
		{ position: k.number(), name: k.string() },
		{
			publicFields: ['position', 'name'],
		},
	)
	const schema = defineSchema({ items: items.table.index('by_position', ['position']) })
	const relations = defineRelations({ items }, () => ({}))
	const querying = createQueryEngine({ schema, relations }, { cursor })
	const t = defineTestApp({ schema }).defineModules({}).createTest()
	const query = (opts: PaginationOptions) =>
		t.run((ctx) =>
			querying(managed<DataModelFromSchemaDefinition<typeof schema>>(ctx.db))
				.items.orderBy('by_position')
				.paginate(opts),
		)
	const insert = (position: number) =>
		t.run((ctx) => ctx.db.insert('items', { position, name: String(position) }))
	return { t, query, insert }
}
type Page = Awaited<ReturnType<ReturnType<typeof fixture>['query']>>
const reference = makeFunctionReference<'query', { paginationOpts: PaginationOptions }, Page>(
	'items:list',
)
class Socket {
	static latest: Socket
	onopen: (() => void) | null = null
	onmessage: ((message: { data: string }) => void) | null = null
	onclose: (() => void) | null = null
	onerror: (() => void) | null = null
	readyState = 1
	sent: any[] = []
	constructor() {
		Socket.latest = this
	}
	send(data: string) {
		this.sent.push(JSON.parse(data))
	}
	close() {
		this.readyState = 3
		this.onclose?.()
	}
}
const timestamp = (n: number) => Buffer.from([n, 0, 0, 0, 0, 0, 0, 0]).toString('base64')
async function hookFixture(native: boolean) {
	const f = fixture()
	for (let position = 0; position < 9; position++) await f.insert(position)
	const client = new ConvexReactClient('https://pagination-protocol.convex.cloud', {
		// SAFETY: only the transport is replaced. Convex owns the actual hook, subscriptions and client state.
		webSocketConstructor: Socket as never,
		logger: false,
		unsavedChangesWarning: false,
	})
	let rows: Page['page'] = [],
		loadMore = () => {}
	function Native() {
		const result = usePaginatedQuery(reference, {}, { initialNumItems: 3 })
		rows = result.results
		loadMore = () => result.loadMore(3)
		return null
	}
	function Bounded() {
		const result = usePaginatedList(reference, {}, { pageSize: 3 })
		rows = result.rows
		loadMore = result.fetchNextPage
		return null
	}
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
	const container = document.createElement('div')
	const root = createRoot(container)
	client.connectionState()
	await act(async () =>
		root.render(
			createElement(ConvexProvider, { client }, createElement(native ? Native : Bounded)),
		),
	)
	const socket = Socket.latest
	socket.onopen?.()
	let version = { querySet: 0, identity: 0, ts: timestamp(0) },
		tick = 0
	const active = () => {
		const queries = new Map<number, any>()
		for (const packet of socket.sent.filter((message) => message.type === 'ModifyQuerySet'))
			for (const change of packet.modifications)
				if (change.type === 'Add') queries.set(change.queryId, change)
				else queries.delete(change.queryId)
		return [...queries.values()]
	}
	async function refresh() {
		const queries = active()
		const values = await Promise.all(queries.map((q) => f.query(q.args[0].paginationOpts)))
		const next = {
			querySet: socket.sent.filter((m) => m.type === 'ModifyQuerySet').at(-1)?.newVersion ?? 0,
			identity: 0,
			ts: timestamp(++tick),
		}
		await act(async () =>
			socket.onmessage?.({
				data: JSON.stringify({
					type: 'Transition',
					startVersion: version,
					endVersion: next,
					modifications: queries.map((q, i) => ({
						type: 'QueryUpdated',
						queryId: q.queryId,
						value: convexToJson({ ...values[i] }),
						logLines: [],
						journal: null,
					})),
				}),
			}),
		)
		version = next
	}
	return {
		...f,
		active,
		refresh,
		rows: () => rows,
		async more() {
			await act(async () => loadMore())
		},
		async close() {
			await act(async () => root.unmount())
			await client.close()
		},
	}
}

test('ordinary Convex usePaginatedQuery has no stream boundary journal and demonstrates the documented hole', async () => {
	const f = await hookFixture(true)
	try {
		await f.refresh()
		await f.more()
		await f.refresh()
		await f.more()
		await f.refresh()
		await f.more()
		await f.refresh()
		expect(f.rows().map((row) => row.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
		await f.insert(0.5)
		await f.refresh()
		expect(f.active().every((query) => query.args[0].paginationOpts.endCursor === undefined)).toBe(
			true,
		)
		// This is a characterization, not supported usage: the real hook expects native server journals.
		expect(f.rows().map((row) => row.position)).toEqual([0, 0.5, 1, 3, 4, 5, 6, 7, 8])
	} finally {
		await f.close()
	}
})

test('usePaginatedList preserves all engine rows across middle and boundary inserts', async () => {
	const f = await hookFixture(false)
	try {
		await f.refresh()
		await f.more()
		await f.refresh()
		await f.more()
		await f.refresh()
		await f.more()
		await f.refresh()
		expect(f.rows().map((row) => row.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
		for (const position of [0.5, 2, 2.5, 3.5, 5, 5.5]) {
			await f.insert(position)
			await f.refresh()
		}
		// The growing first ranges request splits; each new bounded child must answer before swapping.
		for (let round = 0; round < 4; round++) await f.refresh()
		expect(f.rows().map((row) => row.position)).toEqual([
			0, 0.5, 1, 2, 2, 2.5, 3, 3.5, 4, 5, 5, 5.5, 6, 7, 8,
		])
		expect(new Set(f.rows().map((row) => row._id)).size).toBe(15)
	} finally {
		await f.close()
	}
})

test('fixed engine endCursor fills its original range irrespective of numItems, with valid split cursors', async () => {
	const f = fixture()
	for (let position = 0; position < 9; position++) await f.insert(position)
	const first = await f.query({ numItems: 3, cursor: null })
	const second = await f.query({ numItems: 3, cursor: first.continueCursor })
	const third = await f.query({ numItems: 3, cursor: second.continueCursor })
	for (const position of [0.5, 1.5, 2, 2.5, 3.5, 5]) await f.insert(position)
	const ranges = [
		{ cursor: null, endCursor: first.continueCursor },
		{ cursor: first.continueCursor, endCursor: second.continueCursor },
		{ cursor: second.continueCursor, endCursor: third.continueCursor },
	]
	const pages = await Promise.all(ranges.map((bounds) => f.query({ numItems: 1, ...bounds })))
	expect(pages.flatMap((page) => page.page.map((row) => row.position))).toEqual([
		0, 0.5, 1, 1.5, 2, 2, 2.5, 3, 3.5, 4, 5, 5, 6, 7, 8,
	])
	for (let i = 0; i < pages.length; i++) {
		const page = pages[i]
		expect(page.pageStatus).toBe('SplitRecommended')
		expect(page.splitCursor).toMatch(/^pc\.2\./)
		const left = await f.query({
			numItems: 1,
			cursor: ranges[i].cursor,
			endCursor: page.splitCursor,
		})
		const right = await f.query({
			numItems: 1,
			cursor: page.splitCursor!,
			endCursor: ranges[i].endCursor,
		})
		expect([...left.page, ...right.page].map((row) => row._id)).toEqual(
			page.page.map((row) => row._id),
		)
	}
	const limited = await f.query({ numItems: 1, ...ranges[0], maximumRowsRead: 2 })
	expect(limited.pageStatus).toBe('SplitRequired')
	expect(limited.isDone).toBe(false)
	expect(limited.splitCursor).toBeTruthy()
	const remainder = await f.query({
		numItems: 1,
		cursor: limited.continueCursor,
		endCursor: ranges[0].endCursor,
	})
	expect([...limited.page, ...remainder.page].map((row) => row._id)).toEqual(
		pages[0].page.map((row) => row._id),
	)
})

test('convexPaginationOptions preserves both native range boundaries and scan limits', () => {
	const input = {
		numItems: 3,
		cursor: 'start',
		endCursor: 'end',
		id: 1,
		maximumRowsRead: 10,
		maximumBytesRead: 1000,
	}
	expect(convexPaginationOptions().parse(input)).toEqual(input)
})
