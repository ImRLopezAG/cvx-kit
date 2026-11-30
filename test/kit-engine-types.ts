import { applySyncEngineEffect } from '../src/effect'
import { Context, Effect } from 'effect'
import { v } from 'convex/values'
import {
	mutationGeneric,
	queryGeneric,
	actionGeneric,
	internalMutationGeneric,
	internalQueryGeneric,
	internalActionGeneric,
	type ApiFromModules,
} from 'convex/server'
import { k } from '../src/k'
import { kCustomMutation } from '../src/registration'
import { effectApiBuilder } from '../src/modules/effect/api'
import { createEffectAuthFunctions } from '../src/effect'
import { syncEngineMutation } from '../src/sync/server'
class Actor extends Context.Service<Actor, { id: string }>()('LedgerActor') {}
class Missing extends Context.Service<Missing, string>()('LedgerMissing') {}
const custom = kCustomMutation(internalMutationGeneric, {
	args: { session: v.string() },
	input: (_ctx, args, extra: { permission: 'write' }) => ({
		ctx: { actor: { id: args.session }, permission: extra.permission },
		args: { made: 42 },
	}),
})
const mutation = syncEngineMutation(
	effectApiBuilder(custom, { services: (ctx) => Context.make(Actor, ctx.actor) }),
)
const command = mutation({
	args: k.strictObject({ amount: k.string().transform((value) => value.length) }),
	returns: k.number(),
	permission: 'write',
	skipConvexValidation: true,
	handler: (ctx, args) => {
		ctx.actor.id.toUpperCase()
		args.made.toFixed()
		args.amount.toFixed()
		return Effect.map(Actor, (actor) => actor.id.length + args.amount)
	},
})
type Ref = ApiFromModules<{ functions: { command: typeof command } }>['functions']['command']
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
const checks: [
	Assert<
		Equal<
			Ref['_args'],
			{ amount: string; session: string; _sync?: { clientId: string; seq: number } }
		>
	>,
	Assert<Equal<Ref['_returnType'], number>>,
	Assert<Equal<Ref['_visibility'], 'internal'>>,
] = [true, true, true]
void checks
// @ts-expect-error Custom builder still requires its extra option.
mutation({ args: {}, handler: () => 1 })
// @ts-expect-error Missing service must not become accepted by the sync wrapper.
mutation({ args: {}, permission: 'write', handler: () => Missing })
const functions = createEffectAuthFunctions(
	{
		query: queryGeneric,
		mutation: mutationGeneric,
		action: actionGeneric,
		internalQuery: internalQueryGeneric,
		internalMutation: internalMutationGeneric,
		internalAction: internalActionGeneric,
		getAuthUser: async () => ({ id: 'user' }),
		mapRole: () => 'owner' as const,
		adminRoles: ['owner'],
	},
	{
		query: {},
		action: {},
		systemQuery: {},
		systemMutation: {},
		systemAction: {},
		mutation: { services: (ctx) => Context.make(Actor, { id: ctx.actor.userId }) },
	},
)
const authenticated = syncEngineMutation(functions.authMutation)({
	args: k.strictObject({ value: k.number() }),
	returns: k.number(),
	handler: (ctx, args) => {
		ctx.actor.userId.toUpperCase()
		return applySyncEngineEffect(
			ctx,
			undefined,
			Effect.map(Actor, (actor) => actor.id.length + args.value),
		)
	},
})
void authenticated
