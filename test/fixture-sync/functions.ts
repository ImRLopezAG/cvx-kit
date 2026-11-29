import {
	makeFunctionReference,
	defineSchema,
	queryGeneric,
	type ApiFromModules,
	type DataModelFromSchemaDefinition,
	type QueryBuilder,
} from 'convex/server'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { k } from '../../src/k'
import { kTable } from '../../src/table'
import { kCustomQuery } from '../../src/registration'
import { defineRelations } from '../../src/relations'
import { createQueryEngine } from '../../src/querying'
import { registerQueryReader } from '../../src/querying/security'

const projects = kTable(
	'projects',
	{ name: k.string(), budget: k.number(), status: k.enum(['active', 'archived']) },
	{ publicFields: ['name', 'budget', 'status'] },
)
export const schema = defineSchema({ projects: projects.table.index('by_budget', ['budget']) })
const relations = defineRelations({ projects }, () => ({}))
const querying = createQueryEngine({
	schema,
	relations,
	cursor: { version: '1', currentKeyId: 'test', keys: { test: new Uint8Array(64).fill(7) } },
})
const native: QueryBuilder<DataModelFromSchemaDefinition<typeof schema>, 'public'> = queryGeneric
const query = kCustomQuery(native, NoOp)
export const list = query({
	args: { status: k.enum(['active', 'archived']) },
	handler: async (ctx, args) => {
		const identity = await ctx.auth.getUserIdentity()
		if (!identity) throw new Error('Access refused')
		return (await ctx.db.query('projects').collect()).filter((row) => row.status === args.status)
	},
})
export const byId = query({
	args: { id: k.id('projects') },
	handler: (ctx, { id }) => ctx.db.get('projects', id),
})
export const names = query({
	args: {},
	handler: async (ctx) =>
		(await ctx.db.query('projects').collect()).map((row) => ({ ref: row._id, name: row.name })),
})
export const summary = query({
	args: {},
	handler: async (ctx) => ({ count: (await ctx.db.query('projects').collect()).length }),
})
export const nested = query({
	args: {
		filter: k.object({
			status: k.enum(['active', 'archived']),
			bounds: k.object({ min: k.number(), max: k.number() }),
		}),
	},
	handler: async (ctx, { filter }) =>
		(await ctx.db.query('projects').collect()).filter(
			(row) =>
				row.status === filter.status &&
				row.budget >= filter.bounds.min &&
				row.budget <= filter.bounds.max,
		),
})
export const page = query({
	args: {
		paginationOpts: k.object({
			cursor: k.string().nullable(),
			numItems: k.number(),
			endCursor: k.string().nullable().optional(),
		}),
		status: k.enum(['active', 'archived']),
		readLimit: k.number().optional(),
	},
	handler: async (ctx, { paginationOpts, status, readLimit }) => {
		const identity = await ctx.auth.getUserIdentity()
		if (!identity) throw new Error('Access refused')
		const db = registerQueryReader(ctx.db, ctx.db, {
			scope: {
				mode: 'authenticated',
				principal: identity.subject,
				organization: null,
				tenant: null,
				role: null,
			},
			rules: {},
			defaultPolicy: 'allow',
		})
		const engine =
			readLimit === undefined
				? querying
				: createQueryEngine({
						schema,
						relations,
						cursor: {
							version: '1',
							currentKeyId: 'test',
							keys: { test: new Uint8Array(64).fill(7) },
						},
						budgets: { readOperations: readLimit },
					})
		return engine({ db }).projects.where({ status }).orderBy('by_budget').paginate(paginationOpts)
	},
})
type Api = ApiFromModules<{
	projects: Pick<
		typeof import('./functions'),
		'byId' | 'list' | 'names' | 'summary' | 'page' | 'nested'
	>
}>
export const api: Api = {
	projects: {
		byId: makeFunctionReference('projects:byId'),
		list: makeFunctionReference('projects:list'),
		names: makeFunctionReference('projects:names'),
		summary: makeFunctionReference('projects:summary'),
		page: makeFunctionReference('projects:page'),
		nested: makeFunctionReference('projects:nested'),
	},
}
