import { convexTest } from 'convex-test'
import {
	queryGeneric,
	mutationGeneric,
	actionGeneric,
	internalQueryGeneric,
	internalMutationGeneric,
	internalActionGeneric,
	anyApi,
	type DataModelFromSchemaDefinition,
	type GenericQueryCtx,
	defineSchema,
} from 'convex/server'
import { ConvexError, type Value } from 'convex/values'
import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'
import { createEffectAuthFunctions, createEffectFoundation } from '../src/effect'
import { createAuthFunctions, type AuthFunctionsConfig } from '../src/auth'
import {
	defineErrorContract,
	type ErrorContract,
	type ErrorDefinitions,
} from '../src/modules/contracts/errors'
import { createQueryEngine, queryFailureContract } from '../src/querying'
import { k } from '../src/k'
import { defineRelations } from '../src/relations'
import { syncEngineKTable } from '../src/sync/server'
import { kTable } from '../src/table'
import { groupDeclarations } from './fixture-querying/field-groups'
import { cursor } from './fixture-querying/scalar'

// Functions that do not declare the sync envelope must transport typed failures exactly as rc.22 did.
const appErrors = defineErrorContract({
	NotFound: { message: 'Record not found', details: { id: k.string() } },
})

/** An app policy that falls back to the engine's fixed failures, as a domain error union does. */
const domainErrors: Pick<ErrorContract<ErrorDefinitions>, 'project'> = {
	project: (error) => {
		const app = appErrors.project(error)
		return app._tag === 'DeclaredFailure' ? app : queryFailureContract.project(error)
	},
}

const builders = {
	query: queryGeneric,
	mutation: mutationGeneric,
	action: actionGeneric,
	internalQuery: internalQueryGeneric,
	internalMutation: internalMutationGeneric,
	internalAction: internalActionGeneric,
}

/**
 * The query fixture, plus the sync engine ledger the registry must own like any schema table.
 * `opaque` gives an app table a `k.any()` field: the registry then has no full identity.
 */
function declarations(opaque: boolean) {
	const base = groupDeclarations()
	const sync_engine = syncEngineKTable()
	const scratch = kTable('scratch', { payload: opaque ? k.any() : k.string() })
	const relations = defineRelations({ ...base.definitions, sync_engine, scratch }, (r) => ({
		clients: { accounts: r.many.accounts({ from: r.clients._id, to: r.accounts.client }) },
		accounts: { owner: r.one.clients({ from: r.accounts.client, to: r.clients._id }) },
	}))
	const schema = defineSchema({
		...base.schema.tables,
		sync_engine: sync_engine.table,
		scratch: scratch.table,
	})
	return { relations, schema }
}

function setup(opaque = false) {
	const f = declarations(opaque)
	type DM = DataModelFromSchemaDefinition<typeof f.schema>
	// One engine per verified department set, so the policy version binds cursors to the departments.
	const makeEngine = (departments: string) =>
		createQueryEngine(f, { cursor, policyVersion: `departments:${departments}` })
	const engines = new Map<string, ReturnType<typeof makeEngine>>()
	// The registry host is whatever the engine reads: the secured auth query context.
	type Host = Parameters<ReturnType<typeof makeEngine>>[0] & Pick<GenericQueryCtx<DM>, 'auth'>
	const departmentsOf = async (ctx: Host) =>
		String((await ctx.auth.getUserIdentity())?.departments ?? '[]')
	const engineFor = (departments: string) => {
		let engine = engines.get(departments)
		if (!engine) {
			engine = makeEngine(departments)
			engines.set(departments, engine)
		}
		return engine
	}
	const finance = createEffectFoundation({
		observability: {
			enabled: false,
			classifyError: () => ({ outcome: 'failed', errorCode: 'FAILED' }),
		},
		writeAudit: () => undefined,
	}).Query({
		context: (host: Host) => host,
		operations: ({ query }) => ({
			listLedger: query({
				input: k.object({
					paginationOpts: k.object({ numItems: k.number(), cursor: k.string().nullable() }),
				}),
				result: k.object({
					page: k.array(k.string()),
					isDone: k.boolean(),
					continueCursor: k.string(),
				}),
				handler: (input, ctx) =>
					Effect.tryPromise({
						try: async () => {
							const engine = engineFor(await departmentsOf(ctx))
							const page = await engine(ctx).clients.paginate(input.paginationOpts)
							return {
								page: page.page.map((row) => row.name),
								isDone: page.isDone,
								continueCursor: page.continueCursor,
							}
						},
						catch: (cause) => cause,
					}),
			}),
		}),
	})
	const config: AuthFunctionsConfig<DM, 'reader'> = {
		...builders,
		getAuthUser: async (ctx) => {
			const identity = await ctx.auth.getUserIdentity()
			return identity ? { id: identity.subject } : null
		},
		mapRole: () => 'reader',
		adminRoles: [],
	}
	// Explicit type arguments would stop the context additions from being inferred.
	const auth = createEffectAuthFunctions(config, {
		query: {
			errors: domainErrors,
			context: (native) => ({ queries: { finance: finance.withContext(native) } }),
		},
		mutation: {},
		action: {},
		systemQuery: {},
		systemMutation: {},
		systemAction: {},
	})
	const pageArgs = {
		paginationOpts: k.object({ numItems: k.number(), cursor: k.string().nullable() }),
	}
	const listLedger = auth.authQuery({
		args: pageArgs,
		handler: (ctx, args) => ctx.queries.finance.exec('listLedger', args),
	})
	const notFound = auth.authQuery({
		args: { id: k.string() },
		handler: (_ctx, args) => Effect.fail(appErrors.create('NotFound', { id: args.id })),
	})
	const typedThrow = auth.authQuery({
		args: { id: k.string() },
		handler: (_ctx, args) => {
			throw new ConvexError({ code: 'APP_DENIED', id: args.id })
		},
	})
	const plain = createAuthFunctions(config)
	// No error policy: the handler's typed ConvexError is the transported failure.
	const plainThrow = plain.authQuery({
		args: { id: k.string() },
		handler: (_ctx, args) => {
			throw new ConvexError({ code: 'APP_DENIED', id: args.id })
		},
	})
	const invalidArgs = plain.authQuery({
		args: { id: k.string().min(3) },
		handler: (_ctx, args) => args.id,
	})
	const t = convexTest(f.schema, {
		'./_generated/server.ts': async () => builders,
		'./finance.ts': async () => ({ listLedger, notFound, typedThrow, plainThrow, invalidArgs }),
	})
	return { t }
}

/** The transported failure data of a call that must reject with a ConvexError, as clients read it. */
async function transported(run: () => Promise<Value>): Promise<{ data: Value; message: string }> {
	try {
		await run()
	} catch (error) {
		if (error instanceof ConvexError) return { data: error.data, message: error.message }
		throw Error('Expected a transported ConvexError', { cause: error })
	}
	throw Error('Expected the call to reject')
}

const identity = (departments: string) => ({
	subject: 'user',
	org_id: 'one',
	role: 'reader',
	departments,
})

describe('Effect API failures without the sync envelope', () => {
	it.each([
		['the sync ledger', false],
		['a table without a full identity', true],
	])('rejects a registry cursor continued under a different binding as invalid-cursor (%s)', async (_name, opaque) => {
		const { t } = setup(opaque)
		await t.run(async (ctx) => {
			for (const name of ['a', 'b', 'c'])
				await ctx.db.insert('clients', {
					tenant: 'one',
					name,
					balance: 1n,
					secret: 's',
					profile: { cents: 1, date: null },
				})
		})
		const issuer = t.withIdentity(identity('["finance"]'))
		const page = await issuer.query(anyApi.finance.listLedger, {
			paginationOpts: { numItems: 1, cursor: null },
		})
		expect(page.page).toHaveLength(1)
		expect(page.isDone).toBe(false)
		// Positive control: the same binding continues.
		const next = await issuer.query(anyApi.finance.listLedger, {
			paginationOpts: { numItems: 1, cursor: page.continueCursor },
		})
		expect(next.page).toHaveLength(1)
		for (const departments of ['[]', '["sales"]', '["finance","sales"]']) {
			const changed = t.withIdentity(identity(departments))
			const caught = await transported(() =>
				changed.query(anyApi.finance.listLedger, {
					paginationOpts: { numItems: 1, cursor: page.continueCursor },
				}),
			)
			expect(caught.data).toEqual({
				_tag: 'DeclaredFailure',
				version: 1,
				code: 'invalid-cursor',
				message: 'Invalid cursor',
				details: {},
			})
			expect(caught.message).toMatch(/invalid-cursor/)
		}
	})

	it('transports an error-contract Effect failure unchanged', async () => {
		const { t } = setup()
		const caught = await transported(() =>
			t.withIdentity(identity('[]')).query(anyApi.finance.notFound, { id: 'row-1' }),
		)
		expect(caught.data).toEqual({
			_tag: 'DeclaredFailure',
			version: 1,
			code: 'NotFound',
			message: 'Record not found',
			details: { id: 'row-1' },
		})
	})

	it('keeps a handler-thrown ConvexError inside the declared error policy', async () => {
		const { t } = setup()
		const caught = await transported(() =>
			t.withIdentity(identity('[]')).query(anyApi.finance.typedThrow, { id: 'row-1' }),
		)
		// A foreign throw inside an Effect builder with an errors policy is a defect: fixed envelope.
		expect(caught.data).toEqual({ _tag: 'UnknownFailure', version: 1 })
	})

	it('transports a plain builder handler ConvexError unchanged', async () => {
		const { t } = setup()
		const caught = await transported(() =>
			t.withIdentity(identity('[]')).query(anyApi.finance.plainThrow, { id: 'row-1' }),
		)
		expect(caught.data).toEqual({ code: 'APP_DENIED', id: 'row-1' })
	})

	it('rejects invalid k arguments with the same validation failure', async () => {
		const { t } = setup()
		const caught = await transported(() =>
			t.withIdentity(identity('[]')).query(anyApi.finance.invalidArgs, { id: 'x' }),
		)
		expect(caught.data).toEqual({
			code: 'VALIDATION',
			issues: [
				{
					path: ['id'],
					code: 'too_small',
					message: 'Too small: expected string to have >=3 characters',
				},
			],
		})
	})
})
