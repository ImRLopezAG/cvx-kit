/* oxlint-disable anti-slop/no-unknown-parameters -- This builder composes heterogeneous app validators at registration, before native Convex validation. */
import { defineTable, type GenericMutationCtx, type GenericDataModel, type MutationBuilder, type FunctionVisibility, type RegisteredMutation, type GenericDatabaseWriter, type DataModelFromSchemaDefinition, type SchemaDefinition } from 'convex/server'
import { v, type PropertyValidators } from 'convex/values'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { kCustomMutation, type KCustomBuilder, type KArgFields, type KArgsInput, type KArgsOutput, type KReturns } from '../registration'
import { KSchema } from '../k/schema'

/** Convex reserves every leading-underscore table name, including __sync_engine. */
export const SYNC_ENGINE_TABLE = 'sync_engine'
export const syncEngineArgs = { _sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })) }
export type SyncEngineEnvelope = { clientId: string; seq: number }
export type AlreadyApplied = { _sync: 'already-applied' }
export type SyncEngineContext = Pick<GenericMutationCtx<GenericDataModel>, 'db' | 'auth'>

/** One row per authenticated subject and device/scope client id. No client may supply the subject. */
export function syncEngineTable() {
	return defineTable({ subject: v.string(), clientId: v.string(), lastSeq: v.number(), updatedAt: v.number() })
		.index('by_subject_and_clientId', ['subject', 'clientId'])
		.index('by_updatedAt', ['updatedAt'])
}

/** Call inside an ordinary app mutation, in its transaction. Without an envelope it is a passthrough. */
export async function applySyncEngine<Result>(ctx: SyncEngineContext, envelope: SyncEngineEnvelope | undefined, handler: () => Promise<Result>): Promise<Result | AlreadyApplied> {
	if (!envelope) return handler()
	if (!envelope.clientId || envelope.clientId.length > 128 || !Number.isSafeInteger(envelope.seq) || envelope.seq < 1)
		throw new Error('sync_engine requires a clientId of 1..128 characters and a positive safe integer seq')
	const identity = await ctx.auth.getUserIdentity()
	if (!identity) throw new Error('sync_engine requires an authenticated subject')
	// SAFETY: syncEngineTable declares the fixed engine table and both indexes in the host schema.
	const db = ctx.db as GenericDatabaseWriter<EngineModel>
	const row = await db.query(SYNC_ENGINE_TABLE).withIndex('by_subject_and_clientId', q => q.eq('subject', identity.subject).eq('clientId', envelope.clientId)).unique()
	if (row && envelope.seq <= row.lastSeq) return { _sync: 'already-applied' }
	const result = await handler()
	const fields = { lastSeq: envelope.seq, updatedAt: Date.now() }
	if (row) await db.patch(row._id, fields)
	else await db.insert(SYNC_ENGINE_TABLE, { subject: identity.subject, clientId: envelope.clientId, ...fields })
	return result
}

export type SyncEngineBuilder<Context, Visibility extends FunctionVisibility> = <A extends KArgFields, Result>(definition: {
	args: A
	returns?: KReturns
	handler(ctx: Context, args: KArgsOutput<A>): Result | Promise<Result>
}) => RegisteredMutation<Visibility, KArgsInput<A> & { _sync?: SyncEngineEnvelope }, Result | AlreadyApplied>

/** Wrap the app's plain or kit auth mutation builder once. Auth customizations still run before deduplication. */
export function syncEngineMutation<DM extends GenericDataModel, V extends FunctionVisibility>(builder: MutationBuilder<DM, V>): SyncEngineBuilder<GenericMutationCtx<DM>, V>
export function syncEngineMutation<CA extends PropertyValidators, CC extends Record<string, any>, MA extends Record<string, any>, IC, V extends FunctionVisibility, EA extends Record<string, any>>(builder: KCustomBuilder<'mutation', CA, CC, MA, IC, V, EA>): SyncEngineBuilder<Omit<IC, keyof CC> & CC, V>
export function syncEngineMutation(builder: unknown): SyncEngineBuilder<SyncEngineContext, 'public'> {
	// SAFETY: both supported builders accept native field validators and a handler. kCustomMutation preserves an existing kit builder's auth customization.
	const register = kCustomMutation(builder as MutationBuilder<GenericDataModel, 'public'>, NoOp)
	return definition => {
		if (Object.hasOwn(definition.args, '_sync')) throw new Error('sync_engine reserves the _sync argument')
		const returns = definition.returns instanceof KSchema ? definition.returns.outputValidator : definition.returns
		// SAFETY: the wrapper extends exactly the declared args and returns with the optional protocol envelope and duplicate result.
		return register({
			args: { ...definition.args, ...syncEngineArgs },
			returns: returns ? v.union(returns, v.object({ _sync: v.literal('already-applied') })) : undefined,
			handler: (ctx, args) => {
				const { _sync, ...caller } = args
				// SAFETY: native validation checked the reserved envelope and original fields before handler dispatch.
				return applySyncEngine(ctx, _sync as SyncEngineEnvelope | undefined, async () => {
					// SAFETY: native validation and the composed kit builder parsed the caller args.
					const result = await definition.handler(ctx, caller as KArgsOutput<typeof definition.args>)
					return definition.returns instanceof KSchema ? definition.returns.parse(result) : result
				})
			},
		}) as ReturnType<SyncEngineBuilder<SyncEngineContext, 'public'>>
	}
}

/** Run only from an internal maintenance mutation. Cleanup ends deduplication for these devices: keep rows longer than any supported offline interval. */
export async function cleanupSyncEngine(ctx: { db: GenericDatabaseWriter<GenericDataModel> }, options: { olderThan: number; limit?: number }): Promise<number> {
	const limit = options.limit ?? 100
	if (!Number.isFinite(options.olderThan) || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('sync_engine cleanup requires finite olderThan and limit 1..1000')
	// SAFETY: cleanup accesses only the table supplied by syncEngineTable.
	const db = ctx.db as GenericDatabaseWriter<EngineModel>
	const rows = await db.query(SYNC_ENGINE_TABLE).withIndex('by_updatedAt', q => q.lt('updatedAt', options.olderThan)).take(limit)
	for (const row of rows) await db.delete(row._id)
	return rows.length
}

type EngineModel = DataModelFromSchemaDefinition<SchemaDefinition<{ [SYNC_ENGINE_TABLE]: ReturnType<typeof syncEngineTable> }, true>>
