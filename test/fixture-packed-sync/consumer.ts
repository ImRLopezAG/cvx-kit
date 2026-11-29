import { createSync, createMemoryPersistence, createMemoryInvalidationChannel } from 'cvx-kit/sync'
import { k } from 'cvx-kit/k'
import { kTable } from 'cvx-kit/table'
import { defineRelations } from 'cvx-kit/relations'
import { createQueryEngine } from 'cvx-kit/querying'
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
const schema = defineSchema({ tasks: tasks.table })
const relations = defineRelations({ tasks }, () => ({}))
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
type Api = ApiFromModules<{ tasks: { list: typeof list; page: typeof page } }>
const api: Api = {
	tasks: { list: makeFunctionReference('tasks:list'), page: makeFunctionReference('tasks:page') },
}
export function consumer(client: Parameters<typeof createSync>[0]['client']) {
	const sync = createSync({
		client,
		scope: 'fixture',
		persistence: createMemoryPersistence(),
		channel: createMemoryInvalidationChannel(),
		idleMs: 1000,
		retention: { maxEntries: 8, maxBytes: 4096, maxEntryBytes: 1024, ttlMs: 60000 },
	})
	const rows = sync.list(api.tasks.list, { status: 'open' }, { persist: false })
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
