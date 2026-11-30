import {
	queryGeneric,
	type GenericSchema,
	type SchemaDefinition,
	type DataModelFromSchemaDefinition,
	type GenericQueryCtx,
	type RegisteredQuery,
} from 'convex/server'
import {
	convexToJson,
	type GenericValidator,
	type PropertyValidators,
	type ObjectType,
	type ValidatorJSON,
	type Value,
} from 'convex/values'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { kCustomQuery } from '../registration'
import {
	type RelationTables,
	type RelationDeclarations,
	type RelationRegistry,
	type RelationQueryRow,
	getRelationMetadata,
} from '../relations'
import { type FilterContract, type SharedFilters } from './shared/contract'
import { createQueryEngine } from '../querying'
import { type ManagedQueryContext, type ManagedBudgets } from './security'
import { type CursorCodecConfig } from './cursors'
import { digest } from './planner'
import type { EnginePaginationResult } from '../table'
import { k } from '../k'
import { nativePagination, type NativePagination } from './filters'

export interface BrowseMetadata {
	readonly format: 1
	readonly eligibility: 'coverage'
	readonly fingerprint: string
	readonly fields: FilterContract<Record<string, GenericValidator>>['native']
	readonly projection: readonly string[]
	readonly order: 'asc' | 'desc'
	readonly table: string
	readonly indexFields: readonly string[]
	readonly constraints: import('convex/values').JSONValue
}
const definitions = new WeakMap<object, () => Promise<BrowseMetadata>>()

/** Build-time discovery only certifies queries whose execution this constructor owns. */
export function browseQueryMetadata(query: {
	readonly isQuery: boolean
}): Promise<BrowseMetadata> | undefined {
	return definitions.get(query)?.()
}

export interface BrowseDefinition<
	S extends SchemaDefinition<GenericSchema, boolean>,
	T extends RelationTables,
	D extends RelationDeclarations,
	N extends keyof T & string,
	F extends Record<string, GenericValidator>,
	A extends PropertyValidators,
> {
	schema: S
	relations: RelationRegistry<T, D>
	table: N
	contract: FilterContract<F>
	/** Fixed root index; native search is not a browse mode. */
	index: string
	order?: 'asc' | 'desc'
	/** Maximum requested rows, default 100; integer 1..1000. Read/byte budgets still apply. */
	maxPageSize?: number
	constraints?: SharedFilters<F>
	args?: A
	context: (
		host: GenericQueryCtx<DataModelFromSchemaDefinition<S>>,
		residual: ObjectType<A>,
	) =>
		| ManagedQueryContext<DataModelFromSchemaDefinition<S>>
		| Promise<ManagedQueryContext<DataModelFromSchemaDefinition<S>>>
	version?: string
	policyVersion?: string
	cursor?: CursorCodecConfig
	budgets?: ManagedBudgets
}

/** Registers a root scalar browse with a fixed public DTO, plan and trusted reader adapter. */
export function browseQuery<
	S extends SchemaDefinition<GenericSchema, boolean>,
	const T extends RelationTables,
	const D extends RelationDeclarations,
	N extends keyof T & string,
	const F extends Record<string, GenericValidator>,
	const A extends PropertyValidators = {},
>(
	definition: BrowseDefinition<S, T, D, N, F, A>,
): RegisteredQuery<
	'public',
	ObjectType<A> & { filters?: SharedFilters<F>; paginationOpts: NativePagination },
	Promise<EnginePaginationResult<RelationQueryRow<T, D, N, {}>>>
> {
	try {
		const allowed = new Set([
			'schema',
			'relations',
			'table',
			'contract',
			'index',
			'order',
			'maxPageSize',
			'constraints',
			'args',
			'context',
			'version',
			'policyVersion',
			'cursor',
			'budgets',
		])
		for (const key of Object.keys(definition))
			if (!allowed.has(key))
				throw new Error(`browseQuery does not support ${key}; only root scalar browse is supported`)
		const { schema, relations, table, contract, index, context } = definition
		const maxPageSize = definition.maxPageSize ?? 100
		if (!Number.isSafeInteger(maxPageSize) || maxPageSize < 1 || maxPageSize > 1000)
			throw new Error('browseQuery maxPageSize must be an integer from 1 to 1000')
		const order = definition.order ?? 'asc'
		if (order !== 'asc' && order !== 'desc')
			throw new Error(`browseQuery requires asc or desc order; received "${order}"`)
		const metadata = getRelationMetadata(relations).tables[table]
		if (!metadata || metadata.variant)
			throw new Error('browseQuery requires a registry-bound non-variant table')
		const selectedIndex = metadata.indexes.find((item) => item.name === index)
		if (!selectedIndex) {
			const reason = metadata.searchIndexes.some((item) => item.name === index)
				? 'native search indexes are unsupported; use an exact sync.paginated read of a search endpoint'
				: ['by_creation_time', 'by_id'].includes(index)
					? 'implicit indexes are not supported here; declare an explicit regular index'
					: `not declared as an active regular index; available: ${metadata.indexes.map((item) => item.name).join(', ') || '(none)'}`
			throw new Error(`browseQuery index "${index}": ${reason}`)
		}
		const boundary = relations.tables[table]
		boundary.filters(contract)
		const result = boundary.pageDto({})
		const row = nativeJson(result.validator)
		// The registry generates the fixed public DTO; nested public fields are deliberately unsupported.
		if (row.type !== 'object') throw new Error('Invalid browse result boundary')
		const page = row.value.page.fieldType
		if (page.type !== 'array' || page.value.type !== 'object')
			throw new Error('browseQuery requires a scalar public projection')
		const projection = Object.keys(page.value.value).sort()
		function scalar(json: import('convex/values').ValidatorJSON): boolean {
			return (
				['string', 'number', 'bigint', 'boolean', 'null', 'id', 'literal'].includes(json.type) ||
				(json.type === 'union' && json.value.every(scalar))
			)
		}
		const nonScalar = Object.entries(page.value.value)
			.filter(([, field]) => !scalar(field.fieldType))
			.map(([name]) => name)
			.sort()
		if (nonScalar.length)
			throw new Error(
				`browseQuery requires a scalar public projection; offending fields: ${nonScalar.join(', ')}`,
			)
		const invalidIndexFields = selectedIndex.fields.filter(
			(field) =>
				field !== '_creationTime' &&
				field !== '_id' &&
				(!metadata.fields[field] || !scalar(metadata.fields[field].native)),
		)
		if (invalidIndexFields.length)
			throw new Error(
				`browseQuery index "${index}" requires root scalar fields; unsupported fields: ${invalidIndexFields.join(', ')}`,
			)
		const args = { ...definition.args }
		for (const name of ['filters', 'paginationOpts'])
			if (Object.hasOwn(args, name)) throw new Error(`browseQuery argument "${name}" is reserved`)
		let constraints
		try {
			constraints = contract.schema.parse(structuredClone(definition.constraints ?? {}))
		} catch (cause) {
			throw new Error(
				`browseQuery constraints: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			)
		}
		const engine = createQueryEngine(
			{ schema, relations },
			{
				cursor: definition.cursor,
				maxPageSize,
				budgets: definition.budgets,
				policyVersion: definition.policyVersion,
			},
		)
		// SAFETY: the shared scalar contract parses constraints into Convex values.
		const encodedConstraints = convexToJson(constraints as Value)
		const semantic = JSON.stringify(
			{
				format: 1,
				grammar: 'scalar-1-depth4',
				table,
				fields: contract.native,
				index,
				indexFields: selectedIndex.fields,
				order,
				projection: page.value,
				constraints: encodedConstraints,
				args: Object.fromEntries(
					Object.entries(args).map(([name, validator]) => [
						name,
						{
							json: nativeJson(validator),
							optional: validator.isOptional === 'optional',
						},
					]),
				),
				version: definition.version ?? '1',
				policyVersion: definition.policyVersion ?? '1',
			},
			(_key, value) =>
				Object(value) === value && !Array.isArray(value)
					? Object.fromEntries(
							Object.keys(value)
								.sort()
								.map((key) => [key, value[key]]),
						)
					: value,
		)

		const endpoint = kCustomQuery(
			queryGeneric,
			NoOp,
		)({
			args: {
				...args,
				filters: contract.schema.optional(),
				paginationOpts: nativePagination().extend({
					numItems: k
						.int()
						.min(1)
						.max(
							maxPageSize,
							`browseQuery maxPageSize (${maxPageSize}) exceeded; configure maxPageSize on the server`,
						),
				}),
			},
			returns: result,
			handler: async (host, input) => {
				const { filters, paginationOpts, ...residual } = input
				// SAFETY: native registration validates residual fields against A; reserved fields were excluded.
				const ctx = await context(host, residual as ObjectType<A>)
				// SAFETY: contract binding validates all fields against this table. Engine validates the same root grammar.
				return engine(ctx)
					[table].where(constraints as never)
					.orderBy(index as never)
					.paginate({ ...paginationOpts, filters: filters as never, order })
			},
		})
		let description: Promise<BrowseMetadata> | undefined
		definitions.set(
			endpoint,
			() =>
				(description ??= digest(semantic).then((fingerprint) =>
					Object.freeze({
						format: 1,
						eligibility: 'coverage',
						fingerprint,
						fields: contract.native,
						projection,
						order,
						table,
						indexFields: selectedIndex.fields,
						constraints: encodedConstraints,
					}),
				)),
		)
		// SAFETY: registration uses the exact native residual/filter/page boundaries and registry DTO above.
		return endpoint as RegisteredQuery<
			'public',
			ObjectType<A> & { filters?: SharedFilters<F>; paginationOpts: NativePagination },
			Promise<EnginePaginationResult<RelationQueryRow<T, D, N, {}>>>
		>
	} catch (cause) {
		throw new Error(
			`browseQuery table "${definition.table}": ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		)
	}
}

function nativeJson(validator: GenericValidator): ValidatorJSON {
	// SAFETY: native Convex validators expose JSON at runtime; its public union omits this accessor.
	return (validator as GenericValidator & { json: ValidatorJSON }).json
}
