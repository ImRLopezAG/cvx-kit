import { SyncError } from './errors'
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
	type IndexRangeBuilder,
} from 'convex/server'
import { convexToJson, v, type PropertyValidators, type Value } from 'convex/values'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { kCustomMutation, type KCustomBuilder } from '../registration'
import type { EffectApiBuilder } from '../modules/effect/api'
import { KObject } from '../k/object'
import {
	canonicalBuilderArgs,
	completeBuilderResult,
	rawBuilderArgs,
} from '../registration-completion'
import { k, type KFields } from '../k'
import { kTable } from '../table'

import {
	SYNC_ENGINE_TABLE as ENGINE_TABLE,
	prepare,
	scopeKeys,
	type EngineModel,
} from './server-ledger'

/** Convex reserves every leading-underscore table name, including __sync_engine. */
export const SYNC_ENGINE_TABLE = ENGINE_TABLE
export const syncEngineArgs = {
	_sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })),
}
export type SyncEngineEnvelope = { clientId: string; seq: number }
export type SyncEngineContext = Pick<GenericMutationCtx<GenericDataModel>, 'db' | 'auth'> & {
	meta?: { getFunctionMetadata(): Promise<{ name: string; componentPath: string }> }
}
export type SyncEngineScope = Readonly<Record<string, Value>>
type EngineOptions<Ctx> = {
	/** Retain successful results for identical retries for up to 60 seconds. */
	retainResults?: boolean
	scope?: (ctx: Ctx) => SyncEngineScope | Promise<SyncEngineScope>
	/** Match the schema helper's scope-first index order. */
	scopeFirst?: boolean
}
/** Extra ownership columns must also be supplied by the wrapper's trusted scope callback. */
export function syncEngineTable<F extends PropertyValidators = {}>(
	options: {
		fields?: F
		scopeFirst?: boolean
		/**
		 * Upgrade from rc.23 only: also accept entries that still hold rc.23's `result: any`.
		 * The runtime never reads it and drops it on the row's next write. Remove it once no
		 * row holds `result` (see the sync guide).
		 */
		rc23Results?: boolean
	} = {},
) {
	// SAFETY: omitted extra fields are the empty declaration; supplied fields retain their F.
	const fields = options.fields ?? ({} as F)
	const keys = scopeKeys(fields, options.scopeFirst)
	const lookup = options.scopeFirst
		? [...keys, 'subject', 'clientId']
		: ['subject', 'clientId', ...keys]
	const entry = {
		seq: v.number(),
		resultJson: v.optional(v.string()),
		functionName: v.optional(v.string()),
		argsHash: v.optional(v.string()),
		appliedAt: v.optional(v.number()),
	}
	// SAFETY: the transitional rc.23 field is optional and never read by the runtime.
	const declared = (
		options.rc23Results ? { ...entry, result: v.optional(v.any()) } : entry
	) as typeof entry
	// SAFETY: these index columns are declared above plus the checked host field names.
	return (
		defineTable({
			...fields,
			subject: v.string(),
			clientId: v.string(),
			lastSeq: v.number(),
			updatedAt: v.number(),
			results: v.optional(v.array(v.object(declared))),
		})
			// SAFETY: keys came from this table's checked field declaration.
			.index('by_subject_and_clientId', lookup as never)
			// SAFETY: both table forms declare the updatedAt lifecycle field.
			.index('by_updatedAt', [...(options.scopeFirst ? keys : []), 'updatedAt'] as never)
	)
}

/** Register this boundary in defineRelations, and use its .table in defineSchema. */
export function syncEngineKTable<F extends KFields = {}>(
	options: {
		fields?: F
		scopeFirst?: boolean
		/**
		 * Upgrade from rc.23 only: also accept entries that still hold rc.23's `result: any`.
		 * While it is set a relations registry cannot compute its identity, as on rc.23.
		 * Remove it once no row holds `result` (see the sync guide).
		 */
		rc23Results?: boolean
	} = {},
) {
	// SAFETY: omitted extra fields are the empty declaration; supplied fields retain their F.
	const fields = options.fields ?? ({} as F)
	const keys = scopeKeys(fields, options.scopeFirst)
	const lookup = options.scopeFirst
		? [...keys, 'subject', 'clientId']
		: ['subject', 'clientId', ...keys]
	const entry = {
		seq: k.number(),
		resultJson: k.string().optional(),
		functionName: k.string().optional(),
		argsHash: k.string().optional(),
		appliedAt: k.number().optional(),
	}
	// SAFETY: the transitional rc.23 field is optional and never read by the runtime.
	const declared = (
		options.rc23Results ? { ...entry, result: k.any().optional() } : entry
	) as typeof entry
	const engineFields = {
		...fields,
		subject: k.string(),
		clientId: k.string(),
		lastSeq: k.number(),
		results: k.array(k.object(declared)).optional(),
	}
	// SAFETY: reserved host fields were rejected above, before declaring the boundary.
	const table = kTable<typeof SYNC_ENGINE_TABLE, typeof engineFields>(
		SYNC_ENGINE_TABLE,
		engineFields as never,
	)
	// SAFETY: the k boundary declares the lifecycle column and all checked host columns.
	table.table
		// SAFETY: keys came from this table's checked field declaration.
		.index('by_subject_and_clientId', lookup as never)
		// SAFETY: both table forms declare the updatedAt lifecycle field.
		.index('by_updatedAt', [...(options.scopeFirst ? keys : []), 'updatedAt'] as never)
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
	options: {
		scope?: SyncEngineScope
		scopeFirst?: boolean
		args?: Readonly<Record<string, Value>>
		retainResults?: boolean
	} = {},
): Promise<Result> {
	const commit = await prepare(ctx, envelope, options.scope ?? {}, options.scopeFirst, options)
	const result = await handler()
	await commit(result)
	return result
}

// Resolve native builders before comparing the optional Effect overload: consumers may omit Effect.
export function syncEngineMutation<DM extends GenericDataModel, V extends FunctionVisibility>(
	builder: MutationBuilder<DM, V>,
	options?: EngineOptions<GenericMutationCtx<DM>>,
): KCustomBuilder<'mutation', typeof syncEngineArgs, {}, {}, GenericMutationCtx<DM>, V, {}>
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
		if (Object.hasOwn(fields, '_sync'))
			throw new SyncError('sync_engine reserves the _sync argument')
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
				const commit = await prepare(
					ctx,
					_sync,
					_sync ? ((await options.scope?.(ctx)) ?? {}) : {},
					options.scopeFirst,
					{
						// SAFETY: registration captured native Convex invocation arguments; fingerprint encodes and validates them before hashing.
						args: rawBuilderArgs(ctx) as Readonly<Record<string, Value>> | undefined,
						canonicalArgs: canonicalBuilderArgs(ctx),
						retainResults: options.retainResults,
					},
				)
				const result = await definition.handler(ctx, caller)
				return completeBuilderResult(builder, result, commit)
			},
		})
	}
}

/** Run only from an internal maintenance mutation. Cleanup ends deduplication for these devices: keep rows longer than any supported offline interval. */
export async function cleanupSyncEngine(
	ctx: { db: GenericDatabaseWriter<GenericDataModel> },
	options: { olderThan: number; limit?: number; scope?: SyncEngineScope; scopeFirst?: boolean },
): Promise<number> {
	const limit = options.limit ?? 100
	if (!Number.isFinite(options.olderThan) || !Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw new SyncError('sync_engine cleanup requires finite olderThan and limit 1..1000')
	const scope = options.scope ?? {}
	const keys = scopeKeys(scope, options.scopeFirst)
	if (keys.length && !options.scopeFirst)
		throw new SyncError(
			'sync_engine scoped cleanup requires scopeFirst: true and the matching schema index',
		)
	// SAFETY: cleanup accesses only the table supplied by syncEngineTable.
	const db = ctx.db as GenericDatabaseWriter<EngineModel>
	const rows = await db
		.query(SYNC_ENGINE_TABLE)
		.withIndex('by_updatedAt', (q) => {
			// SAFETY: checked trusted scope keys precede updatedAt in the matching schema index.
			let range = q as IndexRangeBuilder<any, any>
			for (const key of keys) {
				// SAFETY: runtime and schema helpers use the same scope ordering.
				range = range.eq(key, scope[key]) as typeof range
			}
			return range.lt('updatedAt', options.olderThan)
		})
		.take(limit)
	for (const row of rows) await db.delete(row._id)
	return rows.length
}
