/* oxlint-disable anti-slop/no-unknown-parameters -- Registration combines heterogeneous app validators; Convex validates their native form. */
import {
	defineTable,
	mutationGeneric,
	internalMutationGeneric,
	type GenericMutationCtx,
	type GenericDataModel,
	type MutationBuilder,
	type FunctionVisibility,
	type GenericDatabaseWriter,
	type DataModelFromSchemaDefinition,
	type SchemaDefinition,
	type IndexRangeBuilder,
} from 'convex/server'
import { ConvexError, convexToJson, v, type PropertyValidators, type Value } from 'convex/values'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { Effect } from 'effect'
import { kCustomMutation, type KCustomBuilder, type KArgField } from '../registration'
import type { EffectApiBuilder } from '../modules/effect/api'
import { KObject } from '../k/object'
import { k, type KFields } from '../k'
import { kTable } from '../table'

/** Convex reserves every leading-underscore table name, including __sync_engine. */
export const SYNC_ENGINE_TABLE = 'sync_engine'
export const syncEngineArgs = {
	_sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })),
}
export type SyncEngineEnvelope = { clientId: string; seq: number }
export type SyncEngineContext = Pick<GenericMutationCtx<GenericDataModel>, 'db' | 'auth'>
export type SyncEngineScope = Readonly<Record<string, Value>>
type EngineOptions<Ctx> = { scope?: (ctx: Ctx) => SyncEngineScope | Promise<SyncEngineScope> }
const reserved = new Set([
	'subject',
	'clientId',
	'lastSeq',
	'updatedAt',
	'createdAt',
	'archivedAt',
	'_id',
	'_creationTime',
])
/** Extra ownership columns must also be supplied by the wrapper's trusted scope callback. */
export function syncEngineTable<F extends PropertyValidators = {}>(options: { fields?: F } = {}) {
	// SAFETY: omitted extra fields are the empty declaration; supplied fields retain their F.
	const fields = options.fields ?? ({} as F)
	const keys = scopeKeys(fields)
	// SAFETY: these index columns are declared above plus the checked host field names.
	return (
		defineTable({
			...fields,
			subject: v.string(),
			clientId: v.string(),
			lastSeq: v.number(),
			updatedAt: v.number(),
		})
			// SAFETY: keys came from this table's checked field declaration.
			.index('by_subject_and_clientId', ['subject', 'clientId', ...keys] as never)
			// SAFETY: both table forms declare the updatedAt lifecycle field.
			.index('by_updatedAt', ['updatedAt'] as never)
	)
}

/** Register this boundary in defineRelations, and use its .table in defineSchema. */
export function syncEngineKTable<F extends KFields = {}>(options: { fields?: F } = {}) {
	// SAFETY: omitted extra fields are the empty declaration; supplied fields retain their F.
	const fields = options.fields ?? ({} as F)
	const keys = scopeKeys(fields)
	const engineFields = { ...fields, subject: k.string(), clientId: k.string(), lastSeq: k.number() }
	// SAFETY: reserved host fields were rejected above, before declaring the boundary.
	const table = kTable<typeof SYNC_ENGINE_TABLE, typeof engineFields>(
		SYNC_ENGINE_TABLE,
		engineFields as never,
	)
	// SAFETY: the k boundary declares the lifecycle column and all checked host columns.
	table.table
		// SAFETY: keys came from this table's checked field declaration.
		.index('by_subject_and_clientId', ['subject', 'clientId', ...keys] as never)
		// SAFETY: both table forms declare the updatedAt lifecycle field.
		.index('by_updatedAt', ['updatedAt'] as never)
	return table
}

/** Explicit own-row policy for deny-default secured readers/writers. Compose it with tenant rules. */
export function syncEngineRules(subject: string, scope: SyncEngineScope = {}) {
	const permits = async (_ctx: unknown, row: Record<string, Value>) =>
		row.subject === subject &&
		Object.entries(scope).every(
			([key, value]) =>
				Object.hasOwn(row, key) &&
				JSON.stringify(convexToJson(row[key])) === JSON.stringify(convexToJson(value)),
		)
	return { [SYNC_ENGINE_TABLE]: { read: permits, insert: permits, modify: permits } }
}

/** Call inside the app's transaction. Duplicate delivery throws a protocol error, never a different Result. */
export async function applySyncEngine<Result>(
	ctx: SyncEngineContext,
	envelope: SyncEngineEnvelope | undefined,
	handler: () => Result | PromiseLike<Result>,
	options: { scope?: SyncEngineScope } = {},
): Promise<Result> {
	const commit = await prepare(ctx, envelope, options.scope ?? {})
	const result = await handler()
	await commit()
	return result
}

/** Keep the command's typed failures and services in the caller's Effect runtime and transaction. */
export function applySyncEngineEffect<Result, Error, Services>(
	ctx: SyncEngineContext,
	envelope: SyncEngineEnvelope | undefined,
	command: Effect.Effect<Result, Error, Services>,
	options: { scope?: SyncEngineScope } = {},
): Effect.Effect<Result, Error, Services> {
	return Effect.promise(() => prepare(ctx, envelope, options.scope ?? {})).pipe(
		Effect.flatMap((commit) => command.pipe(Effect.tap(() => Effect.promise(commit)))),
	)
}

export function syncEngineMutation<
	CA extends PropertyValidators,
	CC extends Record<string, any>,
	MA extends Record<string, any>,
	IC,
	V extends FunctionVisibility,
	EA extends Record<string, any>,
	Services,
	Added,
	Initialized,
>(
	builder: EffectApiBuilder<'mutation', CA, CC, MA, IC, V, EA, Services, Added, Initialized>,
	options?: EngineOptions<Omit<IC, keyof CC> & CC & Added>,
): EffectApiBuilder<
	'mutation',
	CA & typeof syncEngineArgs,
	CC,
	MA,
	IC,
	V,
	EA,
	Services,
	Added,
	Initialized
>
export function syncEngineMutation<
	CA extends PropertyValidators,
	CC extends Record<string, any>,
	MA extends Record<string, any>,
	IC,
	V extends FunctionVisibility,
	EA extends Record<string, any>,
>(
	builder: KCustomBuilder<'mutation', CA, CC, MA, IC, V, EA>,
	options?: EngineOptions<Omit<IC, keyof CC> & CC>,
): KCustomBuilder<'mutation', CA & typeof syncEngineArgs, CC, MA, IC, V, EA>
export function syncEngineMutation<DM extends GenericDataModel, V extends FunctionVisibility>(
	builder: MutationBuilder<DM, V>,
	options?: EngineOptions<GenericMutationCtx<DM>>,
): KCustomBuilder<'mutation', typeof syncEngineArgs, {}, {}, GenericMutationCtx<DM>, V, {}>
export function syncEngineMutation(builder: Function, options: EngineOptions<any> = {}): Function {
	// Native builders need the kit argument adapter; existing custom/Effect builders already parse it.
	const register: Function =
		builder === mutationGeneric || builder === internalMutationGeneric
			? // SAFETY: identity against the two native registration functions proves the builder kind.
				kCustomMutation(builder as MutationBuilder<GenericDataModel, 'public'>, NoOp)
			: builder
	return (definition: { args?: any; handler: Function }) => {
		const args = definition.args ?? {}
		const fields =
			args instanceof KObject ? args.shape : args.kind === 'object' ? args.fields : args
		if (Object.hasOwn(fields, '_sync')) throw new Error('sync_engine reserves the _sync argument')
		const extended =
			args instanceof KObject
				? args.extend(
						{ _sync: k.object({ clientId: k.string(), seq: k.number() }).optional() },
						{ keepChecks: true },
					)
				: args.kind === 'object'
					? v.object({ ...fields, ...syncEngineArgs })
					: { ...fields, ...syncEngineArgs }
		return register({
			...definition,
			args: extended,
			handler: async (
				ctx: SyncEngineContext,
				// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Opaque caller fields were parsed by the original app builder; only the reserved envelope is consumed here.
				wire: { _sync?: SyncEngineEnvelope; [key: string]: unknown },
			) => {
				const { _sync, ...caller } = wire
				const commit = await prepare(ctx, _sync, _sync ? ((await options.scope?.(ctx)) ?? {}) : {})
				const result = await definition.handler(ctx, caller)
				// Returning the Effect lets the outer Effect builder provide its services and error contract.
				if (Effect.isEffect(result)) return result.pipe(Effect.tap(() => Effect.promise(commit)))
				await commit()
				return result
			},
		})
	}
}

/** Run only from an internal maintenance mutation. Cleanup ends deduplication for these devices: keep rows longer than any supported offline interval. */
export async function cleanupSyncEngine(
	ctx: { db: GenericDatabaseWriter<GenericDataModel> },
	options: { olderThan: number; limit?: number },
): Promise<number> {
	const limit = options.limit ?? 100
	if (!Number.isFinite(options.olderThan) || !Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw new Error('sync_engine cleanup requires finite olderThan and limit 1..1000')
	// SAFETY: cleanup accesses only the table supplied by syncEngineTable.
	const db = ctx.db as GenericDatabaseWriter<EngineModel>
	const rows = await db
		.query(SYNC_ENGINE_TABLE)
		.withIndex('by_updatedAt', (q) => q.lt('updatedAt', options.olderThan))
		.take(limit)
	for (const row of rows) await db.delete(row._id)
	return rows.length
}

type EngineModel = DataModelFromSchemaDefinition<
	SchemaDefinition<{ [SYNC_ENGINE_TABLE]: ReturnType<typeof syncEngineTable> }, true>
>

function scopeKeys(fields: Readonly<Record<string, KArgField | Value>>) {
	const keys = Object.keys(fields).sort()
	for (const key of keys)
		if (reserved.has(key)) throw new Error(`sync_engine reserves field ${key}`)
	return keys
}

async function prepare(
	ctx: SyncEngineContext,
	envelope: SyncEngineEnvelope | undefined,
	scope: SyncEngineScope,
) {
	if (!envelope) return async () => {}
	if (
		!envelope.clientId ||
		envelope.clientId.length > 128 ||
		!Number.isSafeInteger(envelope.seq) ||
		envelope.seq < 1
	)
		throw new Error(
			'sync_engine requires a clientId of 1..128 characters and a positive safe integer seq',
		)
	const keys = scopeKeys(scope)
	const identity = await ctx.auth.getUserIdentity()
	if (!identity) throw new Error('sync_engine requires an authenticated subject')
	// SAFETY: both schema helpers declare the fixed engine indexes; dynamic scope fields are host-owned.
	const db = ctx.db as GenericDatabaseWriter<EngineModel>
	const row = await db
		.query(SYNC_ENGINE_TABLE)
		.withIndex('by_subject_and_clientId', (q) => {
			// SAFETY: the declared dynamic index has subject/clientId followed by sorted scope keys.
			let range = q as IndexRangeBuilder<any, any>
			// SAFETY: dynamic index terms remain open until every declared scope key is supplied.
			range = range.eq('subject', identity.subject) as typeof range
			// SAFETY: clientId is the second term in both schema declarations.
			range = range.eq('clientId', envelope.clientId) as typeof range
			for (const key of keys) {
				// SAFETY: sorted keys exactly match the remaining declared dynamic index fields.
				range = range.eq(key, scope[key]) as typeof range
			}
			return range
		})
		.unique()
	if (row && envelope.seq <= row.lastSeq)
		throw new ConvexError({ _sync: 'already-applied', ...envelope })
	return async () => {
		const fields = { lastSeq: envelope.seq, updatedAt: Date.now() }
		if (row) await db.patch(row._id, fields)
		else
			await db.insert(SYNC_ENGINE_TABLE, {
				...scope,
				subject: identity.subject,
				clientId: envelope.clientId,
				...fields,
			})
	}
}
