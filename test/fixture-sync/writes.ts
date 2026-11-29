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
import { schema } from './functions'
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
