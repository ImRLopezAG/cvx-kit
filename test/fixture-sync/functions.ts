import {
	makeFunctionReference,
	defineSchema,
	queryGeneric,
	type ApiFromModules,
	type DataModelFromSchemaDefinition,
	type QueryBuilder,
} from 'convex/server'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { syncReceipts } from '../../src/querying'
import { k } from '../../src/k'
import { kTable } from '../../src/table'
import { kCustomQuery } from '../../src/registration'
import { defineRelations } from '../../src/relations'
import { createQueryEngine, browseQuery } from '../../src/querying'
import { defineFilterContract } from '../../src/filters'
import { v } from 'convex/values'
import { registerQueryReader } from '../../src/querying/security'

const projects = kTable(
	'projects',
	{ name: k.string(), budget: k.number(), status: k.enum(['active', 'archived']) },
	{ publicFields: ['name', 'budget', 'status'] },
)
const children = kTable(
	'children',
	{ projectId: k.id('projects'), ordinal: k.number() },
	{ publicFields: ['ordinal'] },
)
const access = kTable('access', { allowed: k.boolean(), generation: k.number().optional() })
const receipts = syncReceipts()
export const schema = defineSchema({
	syncReceipts: receipts.table,
	projects: projects.table
		.index('by_budget', ['budget'])
		.searchIndex('search_name', { searchField: 'name' }),
	children: children.table.index('by_project', ['projectId']),
	access: access.table,
})
export const relations = defineRelations(
	{ projects, access, children, syncReceipts: receipts },
	(r) => ({
		projects: { children: r.many.children({ from: r.projects._id, to: r.children.projectId }) },
	}),
)
const querying = createQueryEngine({
	schema,
	relations,
	cursor: { version: '1', currentKeyId: 'test', keys: { test: new Uint8Array(64).fill(7) } },
})
// Reuse endpoint configuration as a real app does. Request readers remain scope-local.
const pageEngines = new Map<string, typeof querying>()
function pageEngine(readLimit: number | undefined, generation = 1) {
	const key = JSON.stringify([readLimit, generation])
	let engine = pageEngines.get(key)
	if (!engine) {
		engine = createQueryEngine({
			schema,
			relations,
			cursor: {
				version: String(generation),
				currentKeyId: 'test',
				keys: { test: new Uint8Array(64).fill(7) },
			},
			budgets: readLimit === undefined ? {} : { readOperations: readLimit },
		})
		pageEngines.set(key, engine)
	}
	return engine
}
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
		const grant = await ctx.db.query('access').first()
		if (!identity || grant?.allowed === false) throw new Error('Access refused')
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
		const engine = pageEngine(readLimit, grant?.generation)
		return engine({ db }).projects.where({ status }).orderBy('by_budget').paginate(paginationOpts)
	},
})
export const childPage = query({
	args: {
		id: k.id('projects'),
		paginationOpts: k.object({
			cursor: k.string().nullable(),
			numItems: k.number(),
			endCursor: k.string().nullable().optional(),
		}),
	},
	handler: (ctx, { id, paginationOpts }) => {
		const db = registerQueryReader(ctx.db, ctx.db, {
			scope: {
				mode: 'trusted',
				principal: 'fixture',
				tenant: null,
				organization: null,
				role: null,
			},
			rules: {},
			defaultPolicy: 'allow',
		})
		return querying({ db }).projects.relation(id, 'children').paginate(paginationOpts)
	},
})
export const searchPage = query({
	args: {
		text: k.string(),
		paginationOpts: k.object({ cursor: k.string().nullable(), numItems: k.number() }),
	},
	handler: (ctx, { text, paginationOpts }) => {
		const db = registerQueryReader(ctx.db, ctx.db, {
			scope: {
				mode: 'trusted',
				principal: 'fixture',
				tenant: null,
				organization: null,
				role: null,
			},
			rules: {},
			defaultPolicy: 'allow',
		})
		return querying({ db }).projects.search('search_name', text).paginate(paginationOpts)
	},
})

export const browseContract = defineFilterContract({
	name: v.string(),
	budget: v.number(),
	status: v.union(v.literal('active'), v.literal('archived')),
})
// Benchmark-only list aggregation. The generator correctly keeps this free handler exact-only.
export const browseList = query({
	args: { tenant: k.string(), filters: browseContract.schema.optional() },
	handler: async (ctx, { filters, tenant }) => {
		const identity = await ctx.auth.getUserIdentity()
		if (!identity) throw new Error('Access refused')
		const db = registerQueryReader(ctx.db, ctx.db, {
			scope: {
				mode: 'authenticated',
				principal: identity.subject,
				organization: null,
				tenant,
				role: null,
			},
			rules: {},
			defaultPolicy: 'allow',
		})
		const rows = []
		let cursor: string | null = null
		for (;;) {
			const result = await querying({ db })
				.projects.orderBy('by_budget')
				.paginate({ numItems: 100, cursor, filters })
			rows.push(...result.page)
			if (result.isDone) return rows
			cursor = result.continueCursor
		}
	},
})
export const browse = browseQuery({
	schema,
	relations,
	table: 'projects',
	index: 'by_budget',
	contract: browseContract,
	args: { tenant: v.string() },
	cursor: { version: '1', currentKeyId: 'test', keys: { test: new Uint8Array(64).fill(7) } },
	context: async (ctx, { tenant }) => {
		const identity = await ctx.auth.getUserIdentity()
		const grant = await ctx.db.query('access').first()
		if (!identity || grant?.allowed === false) throw new Error('Access refused')
		return {
			db: registerQueryReader(ctx.db, ctx.db, {
				scope: {
					mode: 'authenticated',
					principal: identity.subject,
					organization: null,
					tenant,
					role: null,
				},
				rules: {},
				defaultPolicy: 'allow',
			}),
		}
	},
})

type Api = ApiFromModules<{
	projects: Pick<
		typeof import('./functions'),
		| 'browseList'
		| 'browse'
		| 'byId'
		| 'list'
		| 'names'
		| 'summary'
		| 'page'
		| 'nested'
		| 'childPage'
		| 'searchPage'
	>
}>
export const api: Api = {
	projects: {
		browse: makeFunctionReference('projects:browse'),
		browseList: makeFunctionReference('projects:browseList'),
		byId: makeFunctionReference('projects:byId'),
		childPage: makeFunctionReference('projects:childPage'),
		searchPage: makeFunctionReference('projects:searchPage'),
		list: makeFunctionReference('projects:list'),
		names: makeFunctionReference('projects:names'),
		summary: makeFunctionReference('projects:summary'),
		page: makeFunctionReference('projects:page'),
		nested: makeFunctionReference('projects:nested'),
	},
}
