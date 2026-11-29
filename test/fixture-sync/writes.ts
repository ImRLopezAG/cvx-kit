import {
	mutationGeneric,
	makeFunctionReference,
	type MutationBuilder,
	type DataModelFromSchemaDefinition,
	type ApiFromModules,
} from 'convex/server'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { kCustomMutation } from '../../src/registration'
import { k } from '../../src/k'
import { schema, relations } from './functions'
import { tableMutation } from '../../src/querying'
const native: MutationBuilder<
	DataModelFromSchemaDefinition<typeof schema>,
	'public'
> = mutationGeneric
const mutation = kCustomMutation(native, NoOp)
export const rename = mutation({
	args: { id: k.id('projects'), name: k.string(), fail: k.boolean().optional() },
	handler: async (ctx, args) => {
		if (!(await ctx.auth.getUserIdentity())) throw new Error('Access refused')
		if (args.fail) throw new Error('Rename rejected')
		await ctx.db.patch('projects', args.id, { name: args.name.trim() })
		return args.name.trim()
	},
})
type Api = ApiFromModules<{ writes: Pick<typeof import('./writes'), 'rename'> }>
export const writeApi: Api = { writes: { rename: makeFunctionReference('writes:rename') } }
export const add = mutation({
	args: { name: k.string() },
	handler: async (ctx, { name }) => {
		if (!(await ctx.auth.getUserIdentity())) throw new Error('Access refused')
		return ctx.db.insert('projects', { name: name.trim(), budget: 2, status: 'active' })
	},
})
export const drop = mutation({
	args: { id: k.id('projects') },
	handler: async (ctx, { id }) => {
		if (!(await ctx.auth.getUserIdentity())) throw new Error('Access refused')
		await ctx.db.delete('projects', id)
		return null
	},
})
export const addRef = makeFunctionReference<
	'mutation',
	{ name: string },
	import('convex/values').GenericId<'projects'>
>('writes:add')
export const dropRef = makeFunctionReference<
	'mutation',
	{ id: import('convex/values').GenericId<'projects'> },
	null
>('writes:drop')
export const ping = mutation({
	args: {},
	handler: async (ctx) => {
		if (!(await ctx.auth.getUserIdentity())) throw new Error('Access refused')
		return 'ok' as const
	},
})
export const pingRef = makeFunctionReference<'mutation', {}, 'ok'>('writes:ping')

const owned = {
	schema,
	relations,
	table: 'projects' as const,
	receipts: 'syncReceipts',
	lifetimeMs: 86400000,
	context: async (
		ctx: import('convex/server').GenericMutationCtx<DataModelFromSchemaDefinition<typeof schema>>,
	) => {
		const viewer = await ctx.auth.getUserIdentity()
		if (!viewer) throw new Error('Access refused')
		return { db: ctx.db, scope: viewer.subject }
	},
}
export const renameOwned = tableMutation({
	...owned,
	before: (args) => {
		if (args.name === 'reject') throw new Error('Rejected by domain')
	},
	operation: 'patch',
	fields: { name: k.string() },
})
export const removeOwned = tableMutation({ ...owned, operation: 'remove', fields: {} })
export const insertOwned = tableMutation({
	...owned,
	before: (args) => {
		if (args.name === 'reject') throw new Error('Insert rejected')
	},
	operation: 'insert',
	fields: { name: k.string(), budget: k.number(), status: k.enum(['active', 'archived']) },
})
