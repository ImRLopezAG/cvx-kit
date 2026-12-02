import { kitCollection, createKit, memoryAdapter, type KitClient } from 'cvx-kit/sync'
import { syncEngineTable, syncEngineMutation, SYNC_ENGINE_TABLE } from 'cvx-kit/sync/server'
import { useLiveQuery } from '@tanstack/react-db'
import { defineSchema, defineTable, queryGeneric, mutationGeneric, makeFunctionReference, paginationOptsValidator } from 'convex/server'
import { v, type GenericId } from 'convex/values'
export const schema = defineSchema({ tasks: defineTable({ title: v.string() }), [SYNC_ENGINE_TABLE]: syncEngineTable() })
export const list = queryGeneric({ args: {}, handler: ctx => ctx.db.query('tasks').collect() })
export const detail = queryGeneric({ args: { id: v.id('tasks') }, handler: (ctx, args) => ctx.db.get(args.id) })
export const page = queryGeneric({ args: { paginationOpts: paginationOptsValidator }, handler: (ctx, args) => ctx.db.query('tasks').paginate(args.paginationOpts) })
export const rename = mutationGeneric({ args: { id: v.id('tasks'), title: v.string() }, handler: async (ctx, args) => { await ctx.db.patch(args.id, { title: args.title }); return args.title } })
export const countedRename = syncEngineMutation(mutationGeneric)({ args: { id: v.id('tasks'), title: v.string() }, handler: async (ctx, args) => { await ctx.db.patch(args.id, { title: args.title }); return args.title } })
type Id<TableName extends 'tasks'> = GenericId<TableName>
type Task = { _id: Id<'tasks'>; title: string }
export const refs = {
	list: makeFunctionReference<'query', {}, Task[]>('tasks:list'),
	detail: makeFunctionReference<'query', { id: Id<'tasks'> }, Task | null>('tasks:detail'),
	page: makeFunctionReference<'query', { paginationOpts: { cursor: string | null; numItems: number } }, { page: Task[]; continueCursor: string; isDone: boolean }>('tasks:page'),
	rename: makeFunctionReference<'mutation', { id: Id<'tasks'>; title: string }, string>('tasks:rename'),
}
export function consumer(client: KitClient, id: Id<'tasks'>) {
	const kit = createKit({ client, scope: 'viewer:tenant:grants', adapter: memoryAdapter() })
	const contacts = kit.collection({ id: 'tasks', query: refs.list, mutations: { rename: { mutation: refs.rename, optimistic: (args, tx) => tx.update(args.id, d => { d.title = args.title }) } }, queries: { detail: refs.detail } })
	const result: Promise<string> = contacts.mutations.rename({ id, title: 'new' })
	void result
	// @ts-expect-error mutation IDs keep their Convex table brand
	contacts.mutations.rename({ id: 'unbranded', title: 'bad' })
	// @ts-expect-error native mutation args are required
	contacts.mutations.rename()
	// @ts-expect-error native mutation args reject unknown fields
	contacts.mutations.rename({ id, name: 'bad' })
	// @ts-expect-error query args are required
	contacts.queries.detail({})
	const one = kit.collection({ id: 'one', query: refs.detail, args: { id } })
	const pages = kit.collection({ id: 'pages', query: refs.page, pageSize: 25 })
	// @ts-expect-error native paginated reads require an explicit pageSize
	kit.collection({ id: 'missing-size', query: refs.page })
	const standalone = kitCollection({ id: 'standalone', client, scope: 'viewer', query: refs.list })
	// @ts-expect-error caller never supplies paginationOpts
	kit.collection({ id: 'bad-page', query: refs.page, args: { paginationOpts: { numItems: 1, cursor: null } } })
	// @ts-expect-error required query args cannot be omitted
	kit.collection({ id: 'bad-one', query: refs.detail })
	// @ts-expect-error non-paginated query has no pageSize
	kit.collection({ id: 'bad-list', query: refs.list, pageSize: 2 })
	return { contacts, one, pages, standalone }
}
export function usePackedReads(collections: ReturnType<typeof consumer>) {
	useLiveQuery(collections.contacts)
	useLiveQuery(collections.one)
	useLiveQuery(collections.pages)
	useLiveQuery(q => q.from({ row: collections.standalone }))
}
