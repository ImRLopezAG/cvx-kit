// @vitest-environment node
// Records what rawFunctionArgs(ctx) returns at every builder layer for functions without `_sync`.
// rc.22 (5741f1c3) returned the same values for every customization input and for the service
// principal's args and ctx, and `{}` for every handler context and Effect `context` hook below.
// rc.23 carries the invocation's args to those derived contexts, which the JSDoc now states.
import { convexTest } from 'convex-test'
import {
	actionGeneric,
	anyApi,
	defineSchema,
	internalActionGeneric,
	internalMutationGeneric,
	internalQueryGeneric,
	mutationGeneric,
	queryGeneric,
	type DefaultFunctionArgs,
	type GenericDataModel,
	type GenericQueryCtx,
} from 'convex/server'
import { v } from 'convex/values'
import { Effect } from 'effect'
import { expect, test } from 'vite-plus/test'
import { createAuthFunctions, type AuthFunctionsConfig } from '../src/auth'
import { createEffectAuthFunctions } from '../src/effect'
import { k } from '../src/k'
import { effectApiBuilder } from '../src/modules/effect/api'
import { kCustomFunctions, kCustomQuery, rawFunctionArgs } from '../src/registration'

type Ctx = GenericQueryCtx<GenericDataModel>
const seen: Record<string, DefaultFunctionArgs> = {}
const record = (point: string, ctx: Pick<Ctx, 'auth'>) => {
	// SAFETY: every probe passes the context a builder handed to its callback; rawFunctionArgs only
	// uses it as an identity key.
	seen[point] = { ...rawFunctionArgs(ctx as Ctx) }
}

const builders = {
	query: queryGeneric,
	mutation: mutationGeneric,
	action: actionGeneric,
	internalQuery: internalQueryGeneric,
	internalMutation: internalMutationGeneric,
	internalAction: internalActionGeneric,
}

// A kit builder whose customization consumes `token` and adds a context field.
const plainBuilder = kCustomQuery(queryGeneric, {
	args: { token: v.string() },
	input: async (ctx, _args) => {
		record('plain.input', ctx)
		return { ctx: { added: true }, args: {} }
	},
})
const plain = plainBuilder({
	args: { value: v.string() },
	handler: async (ctx) => {
		record('plain.handler', ctx)
		return null
	},
})

const bound = kCustomFunctions({ argumentFailure: 'declared' }).kCustomQuery(queryGeneric, {
	args: {},
	input: async (ctx) => {
		record('bound.input', ctx)
		return { ctx: {}, args: {} }
	},
})({
	args: { value: v.string() },
	handler: async (ctx) => {
		record('bound.handler', ctx)
		return null
	},
})

// Nested customization: the inner builder sits on the plain builder above.
// SAFETY: kit builders compose at runtime; the public types only accept a native builder here.
const nested = kCustomQuery(plainBuilder as never, {
	args: {},
	input: async (ctx) => {
		record('nested.input', ctx)
		return { ctx: {}, args: {} }
	},
})({
	args: { value: v.string() },
	handler: async (ctx) => {
		record('nested.handler', ctx)
		return null
	},
})

const effectBare = effectApiBuilder(
	queryGeneric,
	{},
)({
	args: { value: v.string() },
	handler: (ctx) => Effect.sync(() => (record('effect.handler', ctx), null)),
})
const effectContext = effectApiBuilder(queryGeneric, {
	context: (ctx: Ctx) => (record('effect.context.hook', ctx), { extra: 1 }),
})({
	args: { value: v.string() },
	handler: (ctx) => Effect.sync(() => (record('effect.context.handler', ctx), null)),
})
const effectOverKit = effectApiBuilder(plainBuilder, {
	context: (ctx: Ctx) => (record('effect.overKit.hook', ctx), { extra: 1 }),
})({
	args: { value: v.string() },
	handler: (ctx) => Effect.sync(() => (record('effect.overKit.handler', ctx), null)),
})

const config: AuthFunctionsConfig<GenericDataModel, 'agent'> = {
	...builders,
	getAuthUser: async (ctx) => {
		record('auth.getAuthUser', ctx)
		const identity = await ctx.auth.getUserIdentity()
		return identity ? { id: identity.subject } : null
	},
	mapRole: () => 'agent',
	adminRoles: [],
}
const principal = (where: string) => (ctx: Ctx, args: DefaultFunctionArgs) => {
	seen[`${where}.principal.args`] = { ...args }
	record(`${where}.principal.ctx`, ctx)
	const organizationId = String(args.organizationId)
	return {
		identity: { subject: 'service', issuer: 'host', tokenIdentifier: 'host|service' },
		user: { id: 'agent' },
		org: { organizationId, role: 'agent' as const },
		role: 'agent' as const,
		actor: { userId: 'agent', organizationId, role: 'agent' as const },
		tenant: organizationId,
	}
}
const auth = createAuthFunctions(config)
const authList = auth.authQuery({
	args: { value: k.string() },
	handler: async (ctx) => {
		record('auth.handler', ctx)
		return null
	},
})
const service = auth.serviceQuery(principal('service'))({
	args: { organizationId: k.string() },
	handler: async (ctx) => {
		record('service.handler', ctx)
		return null
	},
})
// The service principal on a base that is itself a kit custom builder consuming `token`.
const layered = createAuthFunctions({
	...config,
	// SAFETY: kit builders compose at runtime; the config type only names native builders.
	internalQuery: kCustomQuery(internalQueryGeneric, {
		args: { token: v.string() },
		input: async (ctx) => {
			record('layered.base.input', ctx)
			return { ctx: {}, args: {} }
		},
	}) as never,
}).serviceQuery(principal('layered'))({
	args: { organizationId: k.string() },
	handler: async (ctx) => {
		record('layered.handler', ctx)
		return null
	},
})
const effectAuth = createEffectAuthFunctions(config, {
	query: { context: (ctx: Ctx) => (record('effectAuth.hook', ctx), { extra: 1 }) },
	mutation: {},
	action: {},
	systemQuery: {},
	systemMutation: {},
	systemAction: {},
})
const effectAuthList = effectAuth.authQuery({
	args: { value: k.string() },
	handler: (ctx) => Effect.sync(() => (record('effectAuth.handler', ctx), null)),
})
const effectService = effectAuth.serviceQuery(principal('effectService'))({
	args: { organizationId: k.string() },
	handler: (ctx) => Effect.sync(() => (record('effectService.handler', ctx), null)),
})

const t = convexTest(defineSchema({}), {
	'./_generated/server.ts': async () => builders,
	'./probe.ts': async () => ({
		plain,
		bound,
		nested,
		effectBare,
		effectContext,
		effectOverKit,
		authList,
		service,
		layered,
		effectAuthList,
		effectService,
	}),
})

test('rawFunctionArgs at every builder layer of a function without _sync', async () => {
	const user = t.withIdentity({ subject: 'user', org_id: 'org', role: 'agent' })
	const tokenArgs = { token: 't', value: 'x' }
	await user.query(anyApi.probe.plain, tokenArgs)
	await user.query(anyApi.probe.bound, { value: 'x' })
	await user.query(anyApi.probe.nested, tokenArgs)
	await user.query(anyApi.probe.effectBare, { value: 'x' })
	await user.query(anyApi.probe.effectContext, { value: 'x' })
	await user.query(anyApi.probe.effectOverKit, tokenArgs)
	await user.query(anyApi.probe.authList, { value: 'x' })
	await t.query(anyApi.probe.service, { organizationId: 'org' })
	await t.query(anyApi.probe.layered, { organizationId: 'org', token: 't' })
	// The service query shares the query context hook, so it runs first and authQuery records last.
	await t.query(anyApi.probe.effectService, { organizationId: 'org' })
	await user.query(anyApi.probe.effectAuthList, { value: 'x' })
	const value = { value: 'x' }
	const org = { organizationId: 'org' }
	expect(seen).toEqual({
		// Customization input callbacks (the documented availability).
		'plain.input': tokenArgs,
		'bound.input': value,
		'nested.input': value,
		'auth.getAuthUser': value,
		'layered.base.input': { organizationId: 'org', token: 't' },
		// The principal resolver receives the same args object either way.
		'service.principal.args': org,
		'service.principal.ctx': org,
		'layered.principal.args': org,
		'layered.principal.ctx': org,
		'effectService.principal.args': org,
		'effectService.principal.ctx': org,
		// Effect `context` hooks receive the underlying builder's handler context.
		'effect.context.hook': value,
		'effect.overKit.hook': tokenArgs,
		'effectAuth.hook': value,
		// Handler contexts.
		'plain.handler': tokenArgs,
		'bound.handler': value,
		'nested.handler': value,
		'effect.handler': value,
		'effect.context.handler': value,
		'effect.overKit.handler': tokenArgs,
		'auth.handler': value,
		'service.handler': org,
		'layered.handler': org,
		'effectAuth.handler': value,
		'effectService.handler': org,
	})
})
