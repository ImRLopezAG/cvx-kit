import { useLiveQuery } from '@tanstack/react-db'
import { createSync, createMemoryPersistence, createMemoryInvalidationChannel } from 'cvx-kit/sync'
import { k } from 'cvx-kit/k'
import { kTable } from 'cvx-kit/table'
import { defineRelations } from 'cvx-kit/relations'
import {
	createQueryEngine,
	browseQuery,
	registerQueryReader,
	tableMutation,
	syncReceipts,
} from 'cvx-kit/querying'
import { defineFilterContract } from 'cvx-kit/filters'
import { v } from 'convex/values'
import { syncManifest } from './sync-manifest.generated'
import { kCustomQuery } from 'cvx-kit/registration'
import { NoOp } from 'convex-helpers/server/customFunctions'
import {
	defineSchema,
	queryGeneric,
	makeFunctionReference,
	type ApiFromModules,
	type DataModelFromSchemaDefinition,
	type QueryBuilder,
} from 'convex/server'

const tasks = kTable(
	'tasks',
	{ title: k.string(), status: k.enum(['open', 'done']) },
	{ publicFields: ['title', 'status'] },
)
const receipts = syncReceipts()
export const schema = defineSchema({
	tasks: tasks.table.index('by_title', ['title']),
	syncReceipts: receipts.table,
})
const relations = defineRelations({ tasks, syncReceipts: receipts }, () => ({}))
const native: QueryBuilder<DataModelFromSchemaDefinition<typeof schema>, 'public'> = queryGeneric
const query = kCustomQuery(native, NoOp)
export const list = query({
	args: { status: k.enum(['open', 'done']) },
	handler: (ctx, { status }) =>
		ctx.db
			.query('tasks')
			.filter((q) => q.eq(q.field('status'), status))
			.collect(),
})
export const page = query({
	args: {
		paginationOpts: k.object({
			cursor: k.string().nullable(),
			numItems: k.number(),
			endCursor: k.string().nullable().optional(),
		}),
	},
	handler: (ctx, { paginationOpts }) => {
		const querying = createQueryEngine({
			schema,
			relations,
			cursor: {
				version: '1',
				currentKeyId: 'fixture',
				keys: { fixture: new Uint8Array(64).fill(1) },
			},
			trustedAdapter: () => ({
				reader: ctx.db,
				scope: {
					mode: 'trusted' as const,
					principal: 'fixture',
					tenant: null,
					organization: null,
					role: null,
				},
				rules: {},
				defaultPolicy: 'allow' as const,
			}),
		})
		return querying(ctx).tasks.paginate(paginationOpts)
	},
})
export const browse = browseQuery({
	schema,
	relations,
	table: 'tasks',
	index: 'by_title',
	contract: defineFilterContract({
		title: v.string(),
		status: v.union(v.literal('open'), v.literal('done')),
	}),
	args: { tenant: v.string() },
	context: (ctx, { tenant }) => ({
		db: registerQueryReader(ctx.db, ctx.db, {
			scope: { mode: 'trusted', principal: 'fixture', organization: null, tenant, role: null },
			rules: {},
			defaultPolicy: 'allow',
		}),
	}),
})
export const ownedRename = tableMutation({
	schema,
	relations,
	table: 'tasks',
	operation: 'patch',
	fields: { title: k.string() },
	receipts: 'syncReceipts',
	lifetimeMs: 60000,
	context: (host) => ({ db: host.db, scope: 'fixture' }),
})
type Api = ApiFromModules<{
	tasks: {
		list: typeof list
		page: typeof page
		browse: typeof browse
		ownedRename: typeof ownedRename
	}
}>
export const api: Api = {
	tasks: {
		list: makeFunctionReference('tasks:list'),
		page: makeFunctionReference('tasks:page'),
		browse: makeFunctionReference('tasks:browse'),
		ownedRename: makeFunctionReference('tasks:ownedRename'),
	},
}
export function consumer(client: Parameters<typeof createSync>[0]['client']) {
	const sync = createSync({
		client,
		scope: 'fixture',
		manifest: syncManifest,
		persistence: createMemoryPersistence(),
		channel: createMemoryInvalidationChannel(),
		idleMs: 1000,
		retention: { maxEntries: 8, maxBytes: 4096, maxEntryBytes: 1024, ttlMs: 60000 },
	})
	const inferredBrowse = sync.paginated(api.tasks.browse, {
		tenant: 't',
		filters: { status: 'open' },
	})
	const inferredTitle: string | undefined = inferredBrowse.toArray[0]?.page[0]?.title
	void inferredTitle
	const pendingRow = inferredBrowse.toArray[0]?.page[0]
	if (pendingRow && '_sync' in pendingRow) {
		const time: undefined = pendingRow._creationTime
		void time
	}
	const owned: Promise<import('convex/values').GenericId<'tasks'> | null> = sync.mutation(
		api.tasks.ownedRename,
		{ id: 'sync:local:dependency', title: 'queued' },
	)
	void owned
	void sync.mutation(api.tasks.ownedRename, {
		id: 'sync:local:key',
		title: 'queued',
		// @ts-expect-error callers cannot provide the transport receipt envelope
		_sync: { key: 'bad', issuedAt: 0 },
	})
	const frame = inferredBrowse.toArray[0]
	// @ts-expect-error A derived page frame has no continuation string.
	const uncheckedCursor: string = frame!.continueCursor
	// @ts-expect-error Exhaustion is unasserted until the exact page arrives.
	const uncheckedDone: boolean = frame!.isDone
	if (frame?.derived) {
		const cursor: null = frame.continueCursor
		const coverage: 'complete' | 'partial' = frame.coverage
		void cursor
		void coverage
	} else if (frame) {
		const cursor: string = frame.continueCursor
		const done: boolean = frame.isDone
		void cursor
		void done
	}
	void uncheckedCursor
	void uncheckedDone
	// @ts-expect-error residual args remain required
	sync.paginated(api.tasks.browse, { filters: { status: 'open' } })
	// @ts-expect-error filter values are inferred from the constructor
	sync.grid(api.tasks.browse, { tenant: 't', filters: { status: 'invalid' } })
	const rows = sync.list(api.tasks.list, { status: 'open' }, { persist: false })
	const rename = makeFunctionReference<'mutation', { id: string; title: string }, string>(
		'tasks:rename',
	)
	const confirmation: Promise<string> = sync.mutation(
		rename,
		{ id: 'task', title: 'new' },
		{
			optimistic: (edit) => {
				edit.patch(rows, 'task', { title: 'new' })
				// @ts-expect-error projection fields are inferred
				edit.patch(rows, 'task', { title: 42 })
			},
		},
	)
	void confirmation
	// @ts-expect-error mutation args are required
	void sync.mutation(rename)

	const release = rows.utils.retain()
	release()
	sync.getStats()
	void sync.retryInvalidations()
	const title: string | undefined = rows.toArray[0]?.title
	const first = sync.paginated(api.tasks.page, {}, { pageSize: 2 })
	const pageTitle: string | undefined = first.toArray[0]?.page[0]?.title
	const grid = sync.grid(api.tasks.page, {}, { pageSize: 2 })
	const gridTitle: string | undefined = grid.getFrame()?.page[0]?.title
	grid.setAnchor('fixture-id')
	void grid.nextPage()
	const noArgsGrid = sync.grid(api.tasks.page)
	const noArgsPage = sync.paginated(api.tasks.page)
	void noArgsGrid
	void noArgsPage
	void gridTitle
	// @ts-expect-error Native validator unions remain in inferred args.
	sync.list(api.tasks.list, { status: 'invalid' })
	// @ts-expect-error The module owns paginationOpts.
	sync.paginated(api.tasks.page, { paginationOpts: { numItems: 3, cursor: null } })
	// @ts-expect-error A list reference cannot supply a grid envelope.
	sync.grid(api.tasks.list, { status: 'open' })
	// @ts-expect-error Paginated references are not singleton references.
	sync.one(api.tasks.page, { paginationOpts: { cursor: null, numItems: 2 } })
	// @ts-expect-error Paginated references are not list references.
	sync.list(api.tasks.page, { paginationOpts: { cursor: null, numItems: 2 } })
	// @ts-expect-error Required list args cannot be omitted.
	sync.list(api.tasks.list)
	return { title, pageTitle }
}

// Type-only consumer exercise: React observes all four published collection shapes.
export function usePackedReads(sync: ReturnType<typeof createSync>) {
	const one = useLiveQuery(
		sync.one(makeFunctionReference<'query', {}, { title: string } | null>('tasks:detail')),
	)
	const list = useLiveQuery(sync.list(api.tasks.list, { status: 'open' }))
	const page = useLiveQuery(sync.paginated(api.tasks.page, {}))
	const grid = useLiveQuery(sync.grid(api.tasks.page, {}).collection)
	return { one, list, page, grid }
}
