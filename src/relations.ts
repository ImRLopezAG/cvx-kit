import { defineSchema, defineTable, type TableDefinition } from 'convex/server'
import {
	v,
	type GenericId,
	type GenericValidator,
	type ValidatorJSON,
	type JSONValue,
	type Value,
} from 'convex/values'
import { k, type KSchema, type KType } from './k'
import { KDiscriminatedUnion } from './k/kinds'
import { KObject } from './k/object'
import { containsTransform } from './k/parse'
import {
	nativePagination,
	relationFilterSchema,
	scalarPredicateSchema,
	type FieldSchemas,
	type FilterGrammar,
	type PaginationOptionsSchema,
	type ScalarSelection,
	type ScalarPredicate,
} from './querying/filters'
import type { FilterContract, SharedFilters } from './querying/shared/contract'
import {
	lazyRelationFilterSchema,
	deferFilterField,
	unionOf,
	type PaginationValidatorOptions,
} from './querying/shared/filters'
import { canonicalNative, sameNative } from './querying/shared/native-json'
import { pageResult } from './querying/shared/page'
import type { EnginePaginationResult } from './table'
import { pendingRelations, captureRelations } from './table-relations'

/**
 * The filters a browser or untyped caller may build for `Schema`: the native filter type with ID
 * brands relaxed to plain strings. It is deliberately broader than the native function arguments,
 * which keep each ID's table brand.
 */
export type PaginationFiltersInput<Schema extends KType> = Schema['validator']['type'] extends {
	filters?: infer Filters
}
	? InputView<Exclude<Filters, undefined>>
	: never
type InputView<T> =
	T extends GenericId<string>
		? string
		: T extends readonly (infer E)[]
			? InputView<E>[]
			: T extends object
				? { [K in keyof T]: InputView<T[K]> }
				: T

/** Generated object or discriminated-union boundaries. */
export interface RelationTable {
	readonly tableName: string
	/** A `k.object` or `k.discriminatedUnion` of objects, checked on first use. */
	readonly schema: KType
	readonly publicDto: KType
	/** Read on the table's first use, never at declaration. */
	readonly table: TableDefinition
	dto(includeId: true): KType
	/** Whole stored fields; schemas are captured from the native table, never a DTO transform. */
	fieldGroups?: Readonly<Record<string, readonly string[]>>
}
export type RelationTables = Record<string, RelationTable>
export type FieldGroupMode = 'if-permitted' | 'required'
export type FieldGroupRequest<T extends RelationTable> = {
	[K in keyof NonNullable<T['fieldGroups']>]?: FieldGroupMode
}
/** Separate from relation keys so existing selection syntax remains unambiguous. */
export type RelationGroupSelection<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	L extends readonly 1[] = readonly [1, 1, 1, 1],
> = {
	fieldGroups?: FieldGroupRequest<Tables[T]>
	relations?: L extends readonly []
		? never
		: {
				[K in keyof Edges<D, T>]?: RelationGroupSelection<
					Tables,
					D,
					Extract<Target<Edges<D, T>[K]>, keyof Tables>,
					Tail<L>
				>
			}
}
/** Internal admitted runtime tree, independent of user relation names. */
export interface GroupSelection {
	fieldGroups?: Readonly<Record<string, FieldGroupMode>>
	relations?: Readonly<Record<string, GroupSelection>>
}
export type ExactGroupSelection<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	G,
> = G & {
	[K in keyof G]: K extends 'fieldGroups'
		? G[K] & {
				[N in keyof G[K]]: N extends keyof FieldGroupRequest<Tables[T]> ? FieldGroupMode : never
			}
		: K extends 'relations'
			? G[K] & {
					[N in keyof G[K]]: N extends keyof Edges<D, T>
						? ExactGroupSelection<Tables, D, Extract<Target<Edges<D, T>[N]>, keyof Tables>, G[K][N]>
						: never
				}
			: never
}
type StoredValue<V extends GenericValidator> = GenericValidator extends V
	? V['type']
	: V extends {
				kind: 'object'
				fields: infer F extends Record<string, GenericValidator>
		  }
		? { [K in keyof F as F[K]['isOptional'] extends 'optional' ? never : K]: StoredValue<F[K]> } & {
				[K in keyof F as F[K]['isOptional'] extends 'optional' ? K : never]?: StoredValue<F[K]>
			}
		: V extends { kind: 'array'; element: infer E extends GenericValidator }
			? StoredValue<E>[]
			: V extends { kind: 'union'; members: infer M extends GenericValidator[] }
				? StoredValue<M[number]>
				: V extends {
							kind: 'record'
							key: infer K extends GenericValidator
							value: infer E extends GenericValidator
					  }
					? Record<Extract<K['type'], string>, StoredValue<E>>
					: V['type']
type GroupStoredRow<
	T extends RelationTable,
	Row,
	Stored = StoredValue<T['schema']['validator']>,
> = [Tags<T>] extends [never]
	? Stored
	: Extract<Stored, Pick<Row, Extract<Discriminator<T>, keyof Row>>>
type GroupFields<T extends RelationTable, G, Row> = T extends {
	fieldGroups: infer Definitions extends Readonly<Record<string, readonly string[]>>
}
	? {
			[K in keyof G & keyof Definitions]: Pick<
				GroupStoredRow<T, Row>,
				Extract<Definitions[K][number], keyof GroupStoredRow<T, Row>>
			>
		}
	: {}
type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (
	x: infer I,
) => void
	? I
	: never
type IncludedFields<T extends RelationTable, G, Row> = G extends { fieldGroups: infer Requests }
	? UnionToIntersection<
			{
				[K in keyof Requests & keyof GroupFields<T, Requests, Row>]: Requests[K] extends 'required'
					? GroupFields<T, Requests, Row>[K]
					: Partial<GroupFields<T, Requests, Row>[K]>
			}[keyof Requests & keyof GroupFields<T, Requests, Row>]
		>
	: {}
type NestedGroups<G, K extends PropertyKey> = G extends { relations: infer R }
	? K extends keyof R
		? R[K]
		: {}
	: {}
/** Internal named declaration dependency; excluded from the supported relations facade. */
export interface SelectionMask {
	[key: string]: true | SelectionMask
}
type DocumentFields<S> =
	S extends KDiscriminatedUnion<infer _Key, infer O>
		? O[number] extends infer B
			? B extends KObject<infer F>
				? F
				: never
			: never
		: S extends KObject<infer F>
			? F
			: never
type AllKeys<F> = F extends unknown ? keyof F : never
type FieldAt<F, K extends PropertyKey> = F extends unknown
	? K extends keyof F
		? F[K]
		: never
	: never
type NativeDomain<V> = V extends {
	kind: 'union'
	members: infer M extends GenericValidator[]
}
	? NativeDomain<M[number]>
	: V extends { kind: 'null' }
		? never
		: V extends { kind: infer K; type: infer Value }
			? readonly [K, Exclude<Value, undefined>]
			: never
type DomainAt<F, K extends PropertyKey> = F extends unknown
	? K extends keyof F
		? F[K] extends KType
			? NativeDomain<F[K]['validator']>
			: never
		: never
	: never
type CompatibleBranches<F, K extends keyof F, Domain = DomainAt<F, K>> = F extends unknown
	? Same<DomainAt<F, K>, Domain>
	: never
type Discriminator<T extends RelationTable> = DiscriminatorOf<T['schema']>
type DiscriminatorOf<S> = S extends KDiscriminatedUnion<infer Key, infer _Options> ? Key : never
type Fields<
	T extends RelationTable,
	F = DocumentFields<T['schema']>,
> = string extends T['tableName']
	? FieldSchemas
	: [Discriminator<T>] extends [never]
		? T['schema'] extends KObject<infer ObjectFields>
			? { [K in keyof ObjectFields]: Extract<ObjectFields[K], KType> }
			: never
		: {
				[
					K in Extract<keyof F, string> as K extends Discriminator<T>
						? K
						: false extends CompatibleBranches<F, K>
							? never
							: K
				]: Extract<FieldAt<F, K>, KType>
			}
type BranchFields<T extends RelationTable, Tag extends string> =
	DocumentFields<T['schema']> extends infer F
		? F extends Record<Discriminator<T>, KType>
			? Tag extends F[Discriminator<T>]['_output']
				? F
				: never
			: never
		: never
type Tags<T extends RelationTable> = [Discriminator<T>] extends [never]
	? never
	: Extract<T['schema']['_output'][Discriminator<T>], string>
type Native<T extends RelationTable, K extends keyof Fields<T>> = Fields<T>[K]['validator']['type']
const fieldBrand: unique symbol = Symbol('relationField')
const edgeBrand: unique symbol = Symbol('relationEdge')
type Comparable<Value> = Exclude<Value, null | undefined>
type IdMembers<Value, Registered extends string> = [Comparable<Value>] extends [never]
	? never
	: [Comparable<Value>] extends [GenericId<string>]
		? Extract<Comparable<Value>, GenericId<string>>['__tableName'] & Registered
		: never
type Same<A, B> = [Comparable<A> | Comparable<B>] extends [never]
	? false
	: [Comparable<A>] extends [Comparable<B>]
		? [Comparable<B>] extends [Comparable<A>]
			? true
			: false
		: false

export interface FieldReference<
	Table extends string,
	Field extends string,
	Value,
	Scope extends string = never,
	Registered extends string = string,
	Member extends string = never,
> {
	readonly guard?: RelationGuard<Scope>
	readonly [fieldBrand]: Value
	readonly table: Table
	readonly field: Field
	/** Select a registered native-ID member, retaining this field's nullish wrappers. */
	forTable<const T extends ([Scope] extends [never] ? IdMembers<Value, Registered> : never)>(
		table: T,
	): FieldReference<
		Table,
		Field,
		Extract<Value, GenericId<T> | null | undefined>,
		Scope,
		Registered,
		T
	>
	through<J extends AnyField>(
		junction: J &
			([Member] extends [never] ? {} : never) &
			(J extends FieldReference<string, string, any, any, any, infer M>
				? [M] extends [never]
					? {}
					: never
				: never) &
			(Same<Value, J[typeof fieldBrand]> extends true ? {} : never),
	): ThroughReference<Table, Field, Value, J, Scope>
}
export interface RelationGuard<Tag extends string = string> {
	readonly discriminator: string
	readonly tag: Tag
}
type AnyField = FieldReference<string, string, any, any, any, any>
export interface ThroughReference<
	Table extends string,
	Field extends string,
	Value,
	Junction extends AnyField,
	Scope extends string = never,
> {
	readonly base: FieldReference<Table, Field, Value, Scope>
	readonly junction: Junction
}
type AnyThrough = ThroughReference<string, string, any, AnyField, any>
type Leg = AnyField | AnyThrough
type Base<L extends Leg> = L extends AnyThrough ? L['base'] : L
type JunctionTable<L extends Leg> = L extends AnyThrough ? L['junction']['table'] : never
type CompatibleLegs<F extends Leg, T extends Leg> = F extends AnyThrough
	? T extends AnyThrough
		? Same<JunctionTable<F>, JunctionTable<T>> extends true
			? {}
			: never
		: never
	: T extends AnyThrough
		? never
		: Same<Base<F>[typeof fieldBrand], Base<T>[typeof fieldBrand]> extends true
			? {}
			: never

export interface RelationEdge<
	Source extends string,
	Target extends string,
	Cardinality extends 'one' | 'many',
	SourceScope extends string = never,
	TargetScope extends string = never,
> {
	readonly sourceGuard?: RelationGuard<SourceScope>
	readonly targetGuard?: RelationGuard<TargetScope>
	readonly junctionGuard?: RelationGuard
	readonly sourceMember?: RelationMember
	readonly targetMember?: RelationMember
	readonly [edgeBrand]: true
	readonly source: Source
	readonly target: Target
	readonly cardinality: Cardinality
	readonly from: Leg
	readonly to: Leg
}
interface RelationMember {
	readonly table: string
}
type AnyEdge = RelationEdge<string, string, 'one' | 'many', any, any>
type FieldReferences<Tables extends RelationTables> = {
	[T in keyof Tables]: {
		[K in Extract<keyof Fields<Tables[T]>, string>]: FieldReference<
			Extract<T, string>,
			K,
			Native<Tables[T], K>,
			never,
			Extract<keyof Tables, string>
		>
	}
}
export type BranchBuilder<Tables extends RelationTables> = <
	const T extends keyof Tables & string,
	const Tag extends Tags<Tables[T]>,
>(
	table: T,
	tag: Tag,
) => {
	[K in keyof BranchFields<Tables[T], Tag> & string]: FieldReference<
		T,
		K,
		Extract<BranchFields<Tables[T], Tag>[K], KType>['validator']['type'],
		Tag
	>
}
type Scope<L extends Leg> = NonNullable<Base<L>['guard']>['tag']
type AllReferences<Tables extends RelationTables> = {
	[T in keyof Tables]: FieldReferences<Tables>[T][Extract<keyof FieldReferences<Tables>[T], string>]
}[keyof Tables]
type Builders<Tables extends RelationTables, C extends 'one' | 'many'> = {
	[T in keyof Tables]: <
		F extends AllReferences<Tables> | AnyField | AnyThrough,
		To extends
			| FieldReferences<Tables>[T][Extract<keyof FieldReferences<Tables>[T], string>]
			| AnyField
			| AnyThrough,
	>(
		spec: { from: F; to: To } & CompatibleLegs<F, To> & (Base<To>['table'] extends T ? {} : never),
	) => RelationEdge<Base<F>['table'], Extract<T, string>, C, Scope<F>, Scope<To>>
}
export type RelationBuilder<Tables extends RelationTables> = FieldReferences<Tables> & {
	one: Builders<Tables, 'one'>
	many: Builders<Tables, 'many'>
}
export type RelationDeclarations = Record<string, Record<string, AnyEdge>>
type ExactDeclarations<Tables extends RelationTables, D extends RelationDeclarations> = {
	[T in keyof D]: T extends keyof Tables
		? {
				[K in keyof D[T]]: K extends
					| AllKeys<DocumentFields<Tables[T]['schema']>>
					| 'and'
					| 'or'
					| 'not'
					| 'fields'
					| 'then'
					| ([Tags<Tables[T]>] extends [never] ? never : 'variant' | 'variants')
					| '__proto__'
					| 'constructor'
					| 'prototype'
					? never
					: D[T][K]['source'] extends T
						? D[T][K]
						: never
			}
		: never
}
type Depth = readonly [1, 1, 1, 1]
type Tail<D extends readonly 1[]> = D extends readonly [1, ...infer R extends 1[]] ? R : []
type Edges<D, T> = T extends keyof D ? D[T] : {}
type Target<E> = E extends AnyEdge ? E['target'] : never
export type RelationSelection<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	Level extends readonly 1[] = Depth,
> = Level extends readonly []
	? Record<string, never>
	: {
			[K in keyof Edges<D, T>]?:
				| true
				| RelationSelection<Tables, D, Extract<Target<Edges<D, T>[K]>, keyof Tables>, Tail<Level>>
		}
type BranchTables<Tables extends RelationTables, T extends keyof Tables, Tag extends string> = {
	[K in keyof Tables]: K extends T
		? Omit<Tables[K], 'schema'> & { schema: KObject<BranchFields<Tables[T], Tag>> }
		: Tables[K]
}
type VariantSelections<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	Level extends readonly 1[],
> = {
	[Tag in Tags<Tables[T]>]?: RelationFilterSelection<BranchTables<Tables, T, Tag>, D, T, Level>
}
export type RelationFilterSelection<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	Level extends readonly 1[] = Depth,
> = ([Tags<Tables[T]>] extends [never]
	? ScalarSelection<Fields<Tables[T]>>
	: Omit<ScalarSelection<Fields<Tables[T]>>, 'variants'> & {
			variants?:
				| ('variants' extends keyof ScalarSelection<Fields<Tables[T]>> ? true : never)
				| VariantSelections<Tables, D, T, Level>
		}) &
	(Level extends readonly []
		? {}
		: {
				[K in keyof Edges<D, T>]?: RelationFilterSelection<
					Tables,
					D,
					Extract<Target<Edges<D, T>[K]>, keyof Tables>,
					Tail<Level>
				>
			})
type ExactOutputMask<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	L extends readonly 1[] = Depth,
> = S & {
	[K in keyof S]: L extends readonly []
		? never
		: K extends keyof Edges<D, T>
			? S[K] extends true
				? true
				: ExactOutputMask<Tables, D, Extract<Target<Edges<D, T>[K]>, keyof Tables>, S[K], Tail<L>>
			: never
}
type ExactFilterMask<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	L extends readonly 1[] = Depth,
> = S & {
	[K in keyof S]: K extends ([Tags<Tables[T]>] extends [never] ? never : 'variants')
		? S[K] extends true
			? K extends keyof ScalarSelection<Fields<Tables[T]>>
				? true
				: never
			: S[K] & {
					[Tag in keyof S[K]]: Tag extends Tags<Tables[T]>
						? ExactFilterMask<
								BranchTables<Tables, T, Extract<Tag, string>>,
								D,
								T,
								S[K][Tag],
								Tail<L>
							>
						: never
				}
		: K extends keyof ScalarSelection<Fields<Tables[T]>>
			? S[K] extends true
				? true
				: never
			: L extends readonly []
				? never
				: K extends keyof Edges<D, T>
					? S[K] extends true
						? never
						: ExactFilterMask<
								Tables,
								D,
								Extract<Target<Edges<D, T>[K]>, keyof Tables>,
								S[K],
								Tail<L>
							>
					: never
}
type ScalarValues<T extends RelationTable, S, Side extends 'input' | 'output'> = {
	[K in Extract<keyof S, keyof Fields<T>>]?: ScalarPredicate<Fields<T>[K], Side>
}
export type RelationFilters<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	Side extends 'input' | 'output' = 'output',
	Level extends readonly 1[] = Depth,
> = Omit<
	ScalarValues<Tables[T], S, Side>,
	'and' | 'or' | 'not' | 'fields' | ([Tags<Tables[T]>] extends [never] ? never : 'variant')
> & {
	fields?: ScalarValues<Tables[T], S, Side>
} & VariantFilters<Tables, D, T, S, Side, Level> &
	(Level extends readonly []
		? {}
		: {
				[K in Extract<keyof S, keyof Edges<D, T>>]?: Edges<D, T>[K] extends RelationEdge<
					string,
					infer Target,
					infer C,
					any,
					any
				>
					? C extends 'one'
						? RelationFilters<
								Tables,
								D,
								Extract<Target, keyof Tables>,
								S[K],
								Side,
								Tail<Level>
							> | null
						: | {
									some: RelationFilters<
										Tables,
										D,
										Extract<Target, keyof Tables>,
										S[K],
										Side,
										Tail<Level>
									>
							  }
							| {
									none: RelationFilters<
										Tables,
										D,
										Extract<Target, keyof Tables>,
										S[K],
										Side,
										Tail<Level>
									>
							  }
					: never
			} & {
				and?: readonly RelationFilters<Tables, D, T, S, Side, Tail<Level>>[]
				or?: readonly RelationFilters<Tables, D, T, S, Side, Tail<Level>>[]
				not?: RelationFilters<Tables, D, T, S, Side, Tail<Level>>
			})
type VariantFilters<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	Side extends 'input' | 'output',
	L extends readonly 1[],
> = L extends readonly []
	? {}
	: S extends { variants: infer V }
		? V extends true
			? {}
			: {
					variant?: {
						[Tag in keyof V]: Tag extends Tags<Tables[T]>
							? {
									tag: Tag
									filters: RelationFilters<
										BranchTables<Tables, T, Extract<Tag, string>>,
										D,
										T,
										V[Tag] & Omit<S, 'variants'>,
										Side,
										Tail<L>
									>
								}
							: never
					}[keyof V]
				}
		: {}
type PublicRow<T extends RelationTable> = T['publicDto']['_output'] & {
	_id: GenericId<T['tableName']>
}
export type ScopedRelationRow<Row, Scope extends string, Key extends PropertyKey> = [
	Scope,
] extends [never]
	? Row
	: Extract<Row, Record<Key, Scope>>
type ComposeRelationRow<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	Level extends readonly 1[],
	Row,
	G = {},
> = Row extends unknown
	? Row &
			IncludedFields<Tables[T], G, Row> &
			(Level extends readonly []
				? {}
				: {
						[K in keyof S]: K extends keyof Edges<D, T>
							? Edges<D, T>[K] extends RelationEdge<
									string,
									infer Target,
									infer C,
									infer SourceScope,
									infer TargetScope
								>
								? C extends 'one'
									? (
											[SourceScope] extends [never]
												? true
												: Row extends ScopedRelationRow<Row, SourceScope, Discriminator<Tables[T]>>
													? true
													: false
										) extends true
										? ScopedRelationRow<
												RelationRow<
													Tables,
													D,
													Extract<Target, keyof Tables>,
													S[K] extends true ? {} : S[K],
													Tail<Level>,
													NestedGroups<G, K>
												>,
												TargetScope,
												Discriminator<Tables[Extract<Target, keyof Tables>]>
											> | null
										: null
									: EnginePaginationResult<
											ScopedRelationRow<
												RelationRow<
													Tables,
													D,
													Extract<Target, keyof Tables>,
													S[K] extends true ? {} : S[K],
													Tail<Level>,
													NestedGroups<G, K>
												>,
												TargetScope,
												Discriminator<Tables[Extract<Target, keyof Tables>]>
											>
										>
								: never
							: never
					})
	: never
export type RelationRow<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	Level extends readonly 1[] = Depth,
	G = {},
> = ComposeRelationRow<Tables, D, T, S, Level, PublicRow<Tables[T]>, G>
export type RelationQueryRow<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
	S,
	Scope extends string = never,
	G = {},
> = ScopedRelationRow<RelationRow<Tables, D, T, S, Depth, G>, Scope, Discriminator<Tables[T]>>
export interface RelationTableHelpers<
	Tables extends RelationTables,
	D extends RelationDeclarations,
	T extends keyof Tables,
> {
	filters<F extends Record<string, GenericValidator>>(
		contract: FilterContract<F>,
	): PaginationOptionsSchema<SharedFilters<F>>
	paginationOpts<const S extends RelationFilterSelection<Tables, D, T>>(
		selection: ExactFilterMask<Tables, D, T, S>,
		options?: PaginationValidatorOptions,
	): PaginationOptionsSchema<RelationFilters<Tables, D, T, S>>
	pageDto<
		const S extends RelationSelection<Tables, D, T>,
		const G extends RelationGroupSelection<Tables, D, T> = {},
	>(
		selection: ExactOutputMask<Tables, D, T, S>,
		groups?: ExactGroupSelection<Tables, D, T, G>,
	): KSchema<EnginePaginationResult<RelationRow<Tables, D, T, S, Depth, G>>>
}
export interface RelationRegistryIdentity {
	readonly identity: string
	readonly version: 1
}
export interface RelationRegistry<Tables extends RelationTables, D extends RelationDeclarations> {
	readonly identity: string
	readonly version: 1
	readonly tables: { [T in keyof Tables]: RelationTableHelpers<Tables, D, T> }
}

export interface RelationFieldMetadata {
	readonly kind: string
	readonly optional: boolean
	readonly nullable: boolean
	readonly idTables: readonly string[]
	readonly native: Readonly<ValidatorJSON>
}
export interface SearchIndexMetadata {
	readonly name: string
	readonly searchField: string
	readonly filterFields: readonly string[]
	readonly staged: boolean
}
export interface RelationTableMetadata {
	readonly searchIndexes: readonly SearchIndexMetadata[]
	readonly fieldGroups: Readonly<Record<string, readonly string[]>>
	readonly fields: Readonly<Record<string, RelationFieldMetadata>>
	readonly variant?: {
		readonly discriminator: string
		readonly tags: readonly string[]
	}
	readonly indexes: readonly {
		readonly name: string
		readonly fields: readonly string[]
	}[]
}
interface TableMetadata {
	searchIndexes: readonly SearchIndexMetadata[]
	fieldGroups: Readonly<Record<string, readonly string[]>>
	/** Stored validators of each group, by `[group, tag]`; their strict objects build on first use. */
	groupFields: Readonly<Record<string, Readonly<Record<string, GenericValidator>>>>
	groupSchemas: Map<string, KObject<any>>
	fields: Record<string, GenericValidator>
	/** Sorted by name on first read; order-free checks use `capturedIndexes`. */
	indexes: { name: string; fields: string[] }[]
	capturedIndexes: readonly { name: string; fields: string[] }[]
	searchIndexList: SearchIndexMetadata[]
	dto: KObject<any> | KDiscriminatedUnion<string, any>
	branches?: {
		discriminator: string
		options: Record<string, { fields: Record<string, GenericValidator>; dto?: KObject<any> }>
	}
	allFields: ReadonlySet<string>
}
interface RegistryMetadata {
	metadata: Record<string, TableMetadata>
	declarations: RelationDeclarations
}
export interface RelationMetadata {
	readonly tables: Readonly<Record<string, RelationTableMetadata>>
	readonly declarations: Readonly<Record<string, Readonly<Record<string, AnyEdge>>>>
}

const groupSources = new WeakMap<RelationTable, RelationTable>()
const registries = new WeakMap<RelationRegistryIdentity, RelationMetadata>()
// Private executor state retains validators and projection, never a database reader.
const executorRegistries = new WeakMap<
	RelationRegistryIdentity,
	{
		internal: RegistryMetadata
		nativeTables: Readonly<Record<string, TableDefinition>>
		streamSchema: ReturnType<typeof defineSchema>
		use(table: string): void
		scopedIdentity(
			tables: readonly string[],
			edges: readonly (readonly [source: string, name: string])[],
		): string
	}
>()
// Field validators resolve on first use of their table; resolvers memoize results and errors.
const refs = new WeakMap<AnyField, () => GenericValidator>()
const memberRefs = new WeakMap<AnyField, RelationMember>()
const throughRefs = new WeakSet<AnyThrough>()
const throughChecks = new WeakMap<AnyThrough, () => void>()
const edgeRefs = new WeakSet<AnyEdge>()
const unsafeNames = ['__proto__', 'constructor', 'prototype']
const reservedEdgeNames = ['and', 'or', 'not', 'fields', 'then', ...unsafeNames]

/** No ID-field inference and no readers: this registry owns declarations/schema helpers only.
 * Initialization, including `declare` and its side effects, runs once on first use, never here.
 * Native table reads also initialize pending registries before schema construction.
 * Per-table checks remain lazy; `verifyRelations` forces every deferred check.
 */
export function defineRelations<
	const Tables extends RelationTables,
	const D extends RelationDeclarations,
>(
	tables: Tables,
	declare: (
		r: RelationBuilder<Tables>,
		branch: BranchBuilder<Tables>,
	) => D & ExactDeclarations<Tables, D>,
): RelationRegistry<Tables, D> {
	// Null once the build has run: a finished registry keeps neither the callback nor its table list.
	let pending: { readonly sources: object[]; readonly hook: () => void } | null = {
		sources: [],
		// A table read from inside `declare` is not a use of the registry being declared.
		hook: () => void (building || initialize()),
	}
	let building = false
	let result: { value: RelationRegistry<Tables, D> } | { error: unknown } | undefined
	function initialize(): RelationRegistry<Tables, D> {
		if (!result) {
			const run = pending
			try {
				if (building) throw new Error('A relation registry cannot be read while it is declared')
				building = true
				const value = buildRelations(tables, declare, registry)
				// A failure recorded by a nested read stands, even when `declare` caught it.
				result ??= { value }
			} catch (error) {
				result = { error }
			}
			building = false
			if (run && pending === run) {
				pending = null
				// A failed registry stays on its tables so a schema read reports it; a built one leaves.
				if (!('error' in result))
					for (const source of run.sources) {
						const hooks = pendingRelations.get(source)
						if (hooks) hooks.splice(hooks.indexOf(run.hook), 1)
					}
			}
		}
		if ('error' in result) throw result.error
		return result.value
	}
	const registry: RelationRegistry<Tables, D> = Object.freeze({
		get identity() {
			return initialize().identity
		},
		get version() {
			return initialize().version
		},
		get tables() {
			return initialize().tables
		},
	})
	for (const table of Object.values(tables)) {
		const source = groupSources.get(table) ?? table
		pending.sources.push(source)
		const hooks = pendingRelations.get(source)
		if (hooks) hooks.push(pending.hook)
		else pendingRelations.set(source, [pending.hook])
	}
	return registry
}

/** Runs every deferred registration check now, for example in a test that should fail CI. */
export function verifyRelations(registry: RelationRegistryIdentity): void {
	void registry.version
	if (!executorRegistries.has(registry)) throw new Error('Unknown relation registry')
	void registry.identity
}

/**
 * A table entry with field groups: whole stored fields a query may request beside the public DTO.
 * Every other member reads through to `table`, so its boundaries stay lazy.
 */
export function withFieldGroups<
	T extends RelationTable,
	const G extends Readonly<Record<string, readonly string[]>>,
>(table: T, fieldGroups: G): T & { readonly fieldGroups: G } {
	// Copied and frozen per table: later edits to the caller's map or arrays cannot reach the engine.
	// SAFETY: the copy has exactly the caller's keys and field-name arrays, so it is a G.
	const groups = Object.freeze(
		Object.fromEntries(
			Object.entries(fieldGroups).map(([group, fields]) => [group, Object.freeze([...fields])]),
		),
	) as G
	const view = new Proxy(table, {
		get: (target, key) => (key === 'fieldGroups' ? groups : memberOf(target, key)),
		has: (target, key) => key === 'fieldGroups' || key in target,
		getOwnPropertyDescriptor: (target, key) =>
			key === 'fieldGroups'
				? { value: groups, enumerable: true, configurable: true, writable: false }
				: Object.getOwnPropertyDescriptor(target, key),
	})
	groupSources.set(view, groupSources.get(table) ?? table)
	// SAFETY: the proxy answers fieldGroups itself and forwards every other member to `table`.
	return view as T & { readonly fieldGroups: G }
}

/** Internal owned executor bridge. Source ownership is checked once by each engine. */
export function getRelationExecutor(registry: RelationRegistryIdentity) {
	void registry.version
	const owned = executorRegistries.get(registry)
	if (!owned) throw new Error('Unknown relation registry')
	const assertSchema = (tables: Readonly<Record<string, TableDefinition>>) => {
		const names = Object.keys(owned.nativeTables)
		if (
			names.length !== Reflect.ownKeys(tables).length ||
			names.some((name) => {
				const descriptor = Object.getOwnPropertyDescriptor(tables, name)
				return (
					!descriptor || !('value' in descriptor) || descriptor.value !== owned.nativeTables[name]
				)
			})
		)
			throw new Error('Native schema/table ownership disagrees with relation registry')
	}
	const branchValidators = new WeakMap<object, { validator: KType; fieldKeys: readonly string[] }>()
	const projectionKeys = new WeakMap<KObject<any>, readonly string[]>()
	const groupDtos = new WeakMap<KObject<any>, Map<string, KObject<any>>>()
	const scalarFields = new Map<string, FieldSchemas>()
	const grammars = new Map<string, FilterGrammar>()
	const filterNodes = new WeakMap<FilterGrammar, Map<number, KType>>()
	function validateDocument(table: string, row: Record<string, Value>): void {
		owned!.use(table)
		const data = owned!.internal.metadata[table]
		if (!data) throw new Error('Unknown query table')
		if (!data.branches) return
		const tag = row[data.branches.discriminator]
		const branch =
			// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Native discriminator admission precedes the captured branch parser.
			typeof tag === 'string' && Object.hasOwn(data.branches.options, tag)
				? data.branches.options[tag]
				: undefined
		if (!branch) throw new Error('Invalid variant document')
		let cached = branchValidators.get(branch)
		const fieldKeys = cached?.fieldKeys ?? Object.keys(branch.fields)
		const entries: [string, Value | undefined][] = []
		// Snapshot ownership before reading getters, as filter().map() did.
		for (const key of fieldKeys) if (Object.hasOwn(row, key)) entries.push([key, undefined])
		for (const entry of entries) entry[1] = row[entry[0]]
		const values = Object.fromEntries(entries)
		if (!cached) {
			cached = { validator: kFromNative(v.object(branch.fields)), fieldKeys }
			branchValidators.set(branch, cached)
		}
		schemaOf(cached.validator)['~parseStrict'](values)
	}
	return Object.freeze({
		streamSchema: owned.streamSchema,
		scopedIdentity: owned.scopedIdentity,
		groups(table: string, groups: GroupSelection) {
			owned.use(table)
			return assertGroups(owned.internal, table, groups)
		},
		validateDocument,
		assertSchema,
		pagination(table: string) {
			owned.use(table)
			const internal = owned.internal
			function grammar(name: string, depth: number, tag?: string): FilterGrammar {
				const grammarKey = JSON.stringify([name, depth, tag ?? null])
				const cached = grammars.get(grammarKey)
				if (cached) return cached
				const data = internal.metadata[name]
				if (!data) throw new Error('Unknown query table')
				const cacheKey = JSON.stringify([name, tag ?? null])
				let fields = scalarFields.get(cacheKey)
				if (!fields) {
					fields = {}
					for (const [name, validator] of Object.entries(
						tag === undefined ? data.fields : data.branches!.options[tag].fields,
					)) {
						// Unsupported stored containers are not scalar-queryable. No validators
						// are reconstructed from JSON; these are the actual native validators.
						if (scalarValidator(validator))
							fields[name] = schemaOf(scalarPredicateSchema(validator)).optional()
					}
					scalarFields.set(cacheKey, fields)
				}
				const result: FilterGrammar = {
					fields,
					variants:
						data.branches && tag === undefined && depth < 4
							? {
									discriminator: data.branches.discriminator,
									options: Object.fromEntries(
										Object.keys(data.branches.options).map((tag) => [
											tag,
											grammar(name, depth + 1, tag),
										]),
									),
								}
							: undefined,
					relations: depth >= 4 ? {} : relationGrammars(name, depth),
				}
				grammars.set(grammarKey, result)
				return result
			}
			// A filter that names a relation is a use of that edge and its target.
			function relationGrammars(name: string, depth: number): FilterGrammar['relations'] {
				const relations: FilterGrammar['relations'] = {}
				for (const edge of Object.keys(internal.declarations[name] ?? {})) {
					let relation: FilterGrammar['relations'][string] | undefined
					lazyMember(relations, edge, () => {
						if (!relation) {
							const declaration = internal.declarations[name][edge]
							owned!.use(declaration.target)
							relation = Object.freeze({
								cardinality: declaration.cardinality,
								target: grammar(declaration.target, depth + 1),
							})
						}
						return relation
					})
				}
				return Object.freeze(relations)
			}
			return nativePagination().extend({
				filters: lazyRelationFilterSchema(grammar(table, 0), filterNodes).optional(),
				order: k.enum(['asc', 'desc']).optional(),
			})
		},
		select(table: string, selection: SelectionMask) {
			owned.use(table)
			assertSelection(selection)
			function visit(table: string, selected: SelectionMask, depth: number): void {
				if (!Object.hasOwn(owned!.internal.metadata, table)) throw new Error('Unknown query table')
				for (const [name, mask] of Object.entries(selected)) {
					const edge = owned!.internal.declarations[table]?.[name]
					if (!edge || depth >= 4)
						throw new Error(`Unknown or too deep relation "${table}.${name}"`)
					if (mask !== true) visit(edge.target, mask, depth + 1)
				}
			}
			visit(table, selection, 0)
		},
		project(
			table: string,
			row: Record<string, Value>,
			eligible: () => boolean,
			groups: readonly string[] = [],
		) {
			if (!eligible()) return null
			owned.use(table)
			const data = owned.internal.metadata[table]
			if (!data) throw new Error('Unknown query table')
			const branch = data.branches
				? data.branches.options[String(row[data.branches.discriminator])]
				: undefined
			if (data.branches && !branch) throw new Error('Invalid variant document')
			const projection = data.dto
			const found: KType | undefined =
				branch?.dto ??
				(projection instanceof KDiscriminatedUnion
					? projectionBranch(projection, data.branches!.discriminator, row)
					: projection)
			if (!(found instanceof KObject)) throw new Error('Invalid variant DTO')
			let dto: KObject<any> = found
			if (groups.length) {
				let variants = groupDtos.get(dto)
				if (!variants) {
					variants = new Map()
					groupDtos.set(dto, variants)
				}
				const key = JSON.stringify([...groups].sort())
				let composed = variants.get(key)
				if (!composed) {
					composed = dto.extend(
						groupValidators(
							data,
							groups,
							undefined,
							data.branches ? String(row[data.branches.discriminator]) : undefined,
						),
					)
					variants.set(key, composed)
				}
				dto = composed
			}
			validateDocument(table, row)
			let keys = projectionKeys.get(dto)
			if (!keys) {
				keys = Object.keys(dto.shape)
				projectionKeys.set(dto, keys)
			}
			// The strict DTO remains the authority. Pick its fields before parsing,
			// matching table projection without spreading any storage-only fields.
			return dto['~parseStrict'](
				Object.fromEntries(
					keys.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]),
				),
			)
		},
	})
}
/** Internal compiler/engine adapter. Registry identity alone cannot forge a registry. */
export function getRelationMetadata(registry: RelationRegistryIdentity): RelationMetadata {
	void registry.version
	const metadata = registries.get(registry)
	if (!metadata) throw new Error('Unknown relation registry')
	return metadata
}

function buildRelations<const Tables extends RelationTables, const D extends RelationDeclarations>(
	tables: Tables,
	declare: (
		r: RelationBuilder<Tables>,
		branch: BranchBuilder<Tables>,
	) => D & ExactDeclarations<Tables, D>,
	registry: RelationRegistry<Tables, D>,
): RelationRegistry<Tables, D> {
	// Initialization checks names; native tables and schemas remain deferred to table use.
	// Native preflight runs before any export or conversion.
	const sources: Record<string, TableSource> = Object.create(null)
	for (const [name, table] of Object.entries(tables)) {
		if (table.tableName !== name || ['one', 'many', ...unsafeNames].includes(name))
			throw new Error(`Invalid relation table "${name}"`)
		sources[name] = tableSource(table)
	}
	const names = Object.keys(sources)
	const nativeTables: Record<string, TableDefinition> = {}
	for (const name of names) lazyMember(nativeTables, name, () => sources[name].native())

	const metadata: Record<string, TableMetadata> = {}
	// Each table materializes at most once, in two tiers: `storedTier` (stored side,
	// enough to validate edges that target it) and `ready` (everything). A
	// failure is cached and rethrown on every later use.
	const states: Record<
		string,
		{ stored?: StoredCapture; data?: TableMetadata; failure?: { error: unknown }; busy?: boolean }
	> = Object.create(null)
	const pending: Record<string, (() => void)[]> = Object.create(null)
	function storedTier(name: string): StoredTier {
		const state = (states[name] ??= {})
		if (state.failure) throw state.failure.error
		const known = state.data ?? state.stored
		if (known) return known
		if (state.busy) throw new Error(`Cyclic relation table materialization "${name}"`)
		state.busy = true
		try {
			return (state.stored = captureStoredTier(name, sources[name].table, sources[name].native()))
		} catch (error) {
			state.failure = { error }
			throw error
		} finally {
			state.busy = false
		}
	}
	function ready(name: string): TableMetadata {
		const state = (states[name] ??= {})
		if (state.failure) throw state.failure.error
		// Field checks below may read their own table again.
		if (state.data) return state.data
		if (state.busy) throw new Error(`Cyclic relation table materialization "${name}"`)
		state.busy = true
		try {
			const { table, native } = sources[name]
			state.data = state.stored
				? finishTable(name, table, state.stored)
				: materializeTable(name, table, native())
			const checks = pending[name] ?? []
			delete pending[name]
			for (const check of checks) check()
			return state.data
		} catch (error) {
			state.data = undefined
			state.failure = { error }
			throw error
		} finally {
			state.busy = false
		}
	}
	// Checks owned by a table run when it materializes, or now if it already has.
	function defer(name: string, check: () => void): void {
		if (states[name]?.data && !states[name].busy) check()
		else (pending[name] ??= []).push(check)
	}
	for (const name of names) lazyMember(metadata, name, () => ready(name))

	const ownRefs = new Set<AnyField>()
	const throughPending: (() => void)[] = []
	const tableRefs: Record<string, Readonly<Record<string, AnyField>>> = Object.create(null)
	const branchRefs = new Map<string, Record<string, AnyField>>()
	const branchTables = new Set<string>()
	function fieldValidator(name: string, field: string, guard?: RelationGuard): GenericValidator {
		const data = storedTier(name)
		const fields = guard ? data.branches?.options[guard.tag]?.fields : data.fields
		if (!fields || !Object.hasOwn(fields, field))
			throw new Error(`Native stored document disagrees with boundary "${name}"`)
		return fields[field]
	}
	const makeReferences = (name: string, fields: readonly string[], guard?: RelationGuard) => {
		const result: Record<string, AnyField> = Object.create(null)
		function makeReference(
			field: string,
			resolve: () => GenericValidator,
			member?: RelationMember,
		): AnyField {
			const ref: AnyField = {
				[fieldBrand]: undefined,
				table: name,
				field,
				guard,
				forTable(table: string) {
					if (guard) throw new Error('forTable on branch-scoped fields is unsupported')
					if (!Object.hasOwn(metadata, table))
						throw new Error('Native ID member table is not registered')
					const selected = once(() => {
						const validator = resolve()
						const members = nativeIdMembers(validator)
						if (!members?.includes(table)) throw new Error('Invalid native ID member selection')
						const id = hasNull(validator) ? v.union(v.id(table), v.null()) : v.id(table)
						return validator.isOptional === 'optional' ? v.optional(id) : id
					})
					defer(name, selected)
					return makeReference(field, selected, Object.freeze({ table }))
				},
				through<J extends AnyField>(junction: J): ThroughReference<string, string, any, J, any> {
					if (member || memberRefs.has(junction))
						throw new Error('forTable with through is unsupported')
					if (!ownRefs.has(junction)) throw new Error('Invalid junction field or registry')
					const result = Object.freeze({ base: ref, junction })
					const check = once(() => {
						if (!compatible(resolve(), refs.get(junction)!()))
							throw new Error('Invalid junction field or registry')
					})
					throughRefs.add(result)
					throughChecks.set(result, check)
					// Needs the junction's stored tier: runs when an edge uses it, or on verification.
					throughPending.push(check)
					return result
				},
			}
			refs.set(ref, resolve)
			if (member) memberRefs.set(ref, member)
			ownRefs.add(ref)
			return Object.freeze(ref)
		}
		// A table exposes every field name, but builds a field's reference on its first read.
		for (const field of fields) {
			const reference = once(() =>
				makeReference(
					field,
					once(() => fieldValidator(name, field, guard)),
				),
			)
			lazyMember(result, field, reference)
		}
		return Object.freeze(result)
	}
	// Field names come from the native skeleton; without one, the table materializes.
	function referencesFor(name: string) {
		return (tableRefs[name] ??= makeReferences(
			name,
			sources[name].skeleton()?.common ?? Object.keys(ready(name).fields),
		))
	}
	type EdgeFactory = (spec: { from: Leg; to: Leg }) => AnyEdge
	const one: Record<string, EdgeFactory> = {}
	const many: Record<string, EdgeFactory> = {}
	const references: Record<
		string,
		Readonly<Record<string, AnyField>> | Readonly<Record<string, EdgeFactory>>
	> = {}
	for (const name of names) {
		lazyMember(references, name, () => referencesFor(name))
		one[name] = (spec) => makeEdge(name, 'one', spec, ownRefs)
		many[name] = (spec) => makeEdge(name, 'many', spec, ownRefs)
	}
	references.one = Object.freeze(one)
	references.many = Object.freeze(many)
	// SAFETY: every native field has a branded reference; mapped builders retain the literal names.
	const builder = Object.freeze(references) as RelationBuilder<Tables>
	// SAFETY: branch references are created only for validated table/tag pairs and retain literal native field types.
	const branch = ((table: string, tag: string) => {
		const key = JSON.stringify([table, tag])
		if (!branchRefs.has(key) && names.includes(table) && !branchTables.has(table)) {
			branchTables.add(table)
			const skeleton = sources[table].skeleton()
			// Object tables have no branches; an unknown skeleton materializes the table.
			const branches = skeleton
				? (skeleton.branches ?? [])
				: Object.entries(ready(table).branches?.options ?? {}).map(
						([tag, branch]) => [tag, Object.keys(branch.fields)] as const,
					)
			const discriminator = skeleton ? skeleton.discriminator : ready(table).branches?.discriminator
			for (const [tag, fields] of branches)
				branchRefs.set(
					JSON.stringify([table, tag]),
					makeReferences(table, fields, Object.freeze({ discriminator: discriminator!, tag })),
				)
		}
		const result = branchRefs.get(key)
		if (!result) throw new Error(`Unknown variant scope "${table}.${tag}"`)
		return result
	}) as BranchBuilder<Tables>
	const supplied = declare(builder, branch)
	const edges: Record<string, Readonly<Record<string, AnyEdge>>> = Object.fromEntries(
		Object.entries(supplied).map(([name, edges]) => [name, Object.freeze({ ...edges })]),
	)
	for (const [source, declared] of Object.entries(edges)) {
		if (!Object.hasOwn(metadata, source)) throw new Error(`Unknown source table "${source}"`)
		const skeleton = sources[source].skeleton()
		for (const [name, edge] of Object.entries(declared)) {
			// Field-name collisions are rechecked against normalized fields on first use.
			if (
				reservedEdgeNames.includes(name) ||
				(skeleton &&
					(skeleton.fields.includes(name) ||
						(skeleton.variant && ['variant', 'variants'].includes(name))))
			)
				throw new Error(`Relation name collision "${name}"`)
			if (
				!edgeRefs.has(edge) ||
				!ownRefs.has(base(edge.from)) ||
				!ownRefs.has(base(edge.to)) ||
				edge.source !== source
			)
				throw new Error('Relation source bucket mismatch')
			assertPathLegs(edge)
		}
	}
	// Each edge validates on its first read: name collisions against the source's
	// normalized fields, then field types and indexes, which need only the stored
	// tier of the tables the edge reaches. Reading every edge validates them all.
	const declarations: RelationDeclarations = {}
	for (const [source, declared] of Object.entries(edges)) {
		const view: Record<string, AnyEdge> = {}
		for (const [name, edge] of Object.entries(declared)) {
			const check = once(() => {
				const data = ready(source)
				if (
					data.allFields.has(name) ||
					(data.branches && ['variant', 'variants'].includes(name)) ||
					reservedEdgeNames.includes(name)
				)
					throw new Error(`Relation name collision "${name}"`)
				validatePath(edge, storedTier)
				// A selected through relation reads the junction's rows: it is a first use.
				if ('base' in edge.from) ready(edge.from.junction.table)
			})
			lazyMember(view, name, () => {
				check()
				return edge
			})
		}
		declarations[source] = Object.freeze(view)
	}
	Object.freeze(declarations)
	const used = new Set<string>()
	// First use of a table runs its own checks. Its edges validate as they are read.
	function use(name: string): void {
		if (used.has(name) || !names.includes(name)) return
		ready(name)
		used.add(name)
	}
	const internal: RegistryMetadata = { metadata, declarations }
	const helpers: Record<
		string,
		{
			filters<F extends Record<string, GenericValidator>>(contract: FilterContract<F>): KType
			paginationOpts(selection: SelectionMask, options?: PaginationValidatorOptions): KType
			pageDto(selection: SelectionMask, groups?: GroupSelection): KType
		}
	> = {}
	for (const table of names) {
		// k records are immutable and their native validators memoised, so a repeated request reuses
		// the boundary it built the first time.
		const pages = new Map<string, KType>()
		const options = new Map<string, KType>()
		helpers[table] = {
			filters<F extends Record<string, GenericValidator>>(contract: FilterContract<F>) {
				use(table)
				if (metadata[table].branches)
					throw new Error('Shared scalar contracts do not support variant tables')
				for (const [field, expected] of Object.entries(contract.native)) {
					const actual = metadata[table].fields[field]
					if (
						!actual ||
						JSON.stringify(nativeJson(actual)) !== JSON.stringify(expected.json) ||
						(actual.isOptional === 'optional') !== expected.optional
					)
						throw new Error(`Shared filter field mismatch "${field}"`)
				}
				return nativePagination().extend({
					filters: contract.schema.optional(),
					order: k.enum(['asc', 'desc']).optional(),
				})
			},
			paginationOpts(selection: SelectionMask, settings?: PaginationValidatorOptions): KType {
				use(table)
				assertSelection(selection)
				const key = JSON.stringify([selection, settings?.validator ?? null])
				let result = options.get(key)
				if (!result) {
					result = nativePagination().extend({
						filters: relationFilterSchema(
							filterGrammar(internal, table, selection),
							undefined,
							settings,
						).optional(),
						order: k.enum(['asc', 'desc']).optional(),
					})
					options.set(key, result)
				}
				return result
			},
			pageDto(selection: SelectionMask, groups: GroupSelection = {}): KType {
				use(table)
				assertSelection(selection)
				assertGroups(internal, table, groups)
				const key = JSON.stringify([selection, groups])
				let result = pages.get(key)
				if (!result) {
					result = pageResult(rowSchema(internal, table, selection, 0, groups))
					pages.set(key, result)
				}
				return result
			},
		}
	}

	let identity: string | undefined
	const tableEntries = new Map<string, unknown[]>()
	// Stable, collision-free canonical metadata encoding. It is an identity, not a secret/hash.
	// Computed on first read; it requires and validates every table and edge.
	function registryIdentity(): string {
		for (const name of names) use(name)
		for (const check of throughPending) check()
		return JSON.stringify([
			2,
			Object.keys(metadata).sort(compareNames).map(tableEntry),
			Object.keys(declarations)
				.sort(compareNames)
				.map((source) => sourceEntry(source)),
		])
	}
	// The same encoding restricted to the given tables and edges, plus every table
	// those edges touch. Engine cursors bind it for exactly what one query uses,
	// so a change elsewhere cannot affect them. Validates and materializes only that.
	function scopedIdentity(
		tables: readonly string[],
		edges: readonly (readonly [source: string, name: string])[],
	): string {
		const reached = new Set<string>()
		const chosen = new Map<string, Set<string>>()
		for (const name of tables) {
			if (!names.includes(name)) throw new Error('Unknown query table')
			reached.add(name)
		}
		for (const [source, name] of edges) {
			if (!Object.hasOwn(declarations, source) || !Object.hasOwn(declarations[source], name))
				throw new Error('Unknown relation')
			const edge = declarations[source][name]
			for (const table of [source, edge.target, ...legTables(edge.from), ...legTables(edge.to)])
				reached.add(table)
			const selected = chosen.get(source) ?? new Set<string>()
			chosen.set(source, selected.add(name))
		}
		for (const name of reached) use(name)
		return JSON.stringify([
			3,
			[...reached].sort(compareNames).map(tableEntry),
			[...chosen.keys()]
				.sort(compareNames)
				.map((source) => sourceEntry(source, chosen.get(source))),
		])
	}
	function sourceEntry(source: string, only?: ReadonlySet<string>): unknown[] {
		return [
			source,
			Object.keys(declarations[source])
				.filter((name) => !only || only.has(name))
				.sort(compareNames)
				.map((name) => {
					const edge = declarations[source][name]
					return [
						name,
						edge.cardinality,
						edge.target,
						serializeLeg(edge.from),
						serializeLeg(edge.to),
					]
				}),
		]
	}
	function tableEntry(name: string): unknown[] {
		let entry = tableEntries.get(name)
		if (!entry) {
			const data = metadata[name]
			entry = [
				name,
				identityFields(data.fields),
				data.branches
					? [
							data.branches.discriminator,
							Object.entries(data.branches.options)
								.sort(([a], [b]) => a.localeCompare(b))
								.map(([tag, branch]) => [tag, identityFields(branch.fields)]),
						]
					: null,
				data.indexes,
				canonicalNative(nativeJson(data.dto.validator)),
				...(Object.keys(data.fieldGroups).length ? [data.fieldGroups] : []),
				...(data.searchIndexes.length ? [{ searchIndexes: data.searchIndexes }] : []),
			]
			tableEntries.set(name, entry)
		}
		return entry
	}
	// SAFETY: helpers are assembled for every validated literal table and mask; schemas derive matching native fields/public DTOs.
	const view = {
		get identity() {
			return (identity ??= registryIdentity())
		},
		version: 1,
		tables: Object.freeze(helpers),
	} as RelationRegistry<Tables, D>
	const snapshots: Record<string, RelationTableMetadata> = {}
	// convex-helpers reads schema.tables[table].indexes live. Supply a genuine
	// private Convex schema whose only purpose is stable stream index metadata.
	const streamTables: Record<string, TableDefinition> = {}
	for (const name of names) {
		lazyMember(
			snapshots,
			name,
			once(() => {
				use(name)
				return snapshotTable(metadata[name])
			}),
		)
		lazyMember(
			streamTables,
			name,
			once(() => {
				use(name)
				return streamTable(metadata[name])
			}),
		)
	}
	registries.set(registry, Object.freeze({ tables: Object.freeze(snapshots), declarations }))
	executorRegistries.set(registry, {
		internal,
		nativeTables: Object.freeze(nativeTables),
		streamSchema: defineSchema(Object.freeze(streamTables)),
		use,
		scopedIdentity,
	})
	return view
}

/** Stored-side registration data: what edge validation needs from a target table. */
interface StoredTier extends Pick<TableMetadata, 'fields' | 'branches' | 'allFields'> {
	capturedIndexes: readonly { name: string; fields: string[] }[]
	searchIndexList: SearchIndexMetadata[]
}
interface StoredCapture extends StoredTier {
	schema: RelationTable['schema']
}
interface BoundaryCapture {
	dto: KObject<any> | KDiscriminatedUnion<string, any>
}

/** One table as declared: its native table and field-name skeleton are read on first use. */
interface TableSource {
	readonly table: RelationTable
	native(): TableDefinition
	skeleton(): NativeSkeleton | undefined
}

/** Every registry view exposes enumerable, immutable getters. */
function lazyMember<T>(target: Record<string, T>, name: string, get: () => T): void {
	Object.defineProperty(target, name, { enumerable: true, get })
}

function compareNames(left: string, right: string): number {
	return left.localeCompare(right)
}

function identityFields(fields: Record<string, GenericValidator>): unknown[] {
	return Object.entries(fields)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([field, validator]) => [field, validator.isOptional, nativeJson(validator)])
}

function tableSource(table: RelationTable): TableSource {
	return {
		table,
		native: once(() => {
			// Field-group declarations are checked first, by descriptor, before any member is read.
			declaredGroups(table)
			const native = captureRelations(() => table.table)
			// Rejects accessors before native export or conversion. Stored parsers never run.
			preflightNative(native)
			return native
		}),
		skeleton: once(() => schemaSkeleton(table)),
	}
}

/** The DTO with its id: an immutable `k` object or variant union that only validates. */
function captureBoundary(table: RelationTable): BoundaryCapture {
	const dto = table.dto(true)
	if (!(dto instanceof KObject) && !(dto instanceof KDiscriminatedUnion))
		throw new Error('Expected object or discriminated union DTO')
	if (!valuePreserving(dto)) throw new Error('Unsupported DTO schema: DTOs only validate')
	return { dto }
}

function exportStored(nativeTable: TableDefinition): NativeTableExport {
	const exported = nativeTableExport(nativeTable)
	assertNativeValidation(exported.documentType)
	return exported
}

function captureIndexes(
	exported: NativeTableExport,
): Pick<StoredTier, 'capturedIndexes' | 'searchIndexList'> {
	const captured = indexExport()['~parseStrict'](exported)
	return {
		searchIndexList: [
			...captured.searchIndexes.map((index) => ({ ...index, staged: false })),
			...captured.stagedSearchIndexes.map((index) => ({
				...index,
				staged: true,
			})),
		].map((index) =>
			Object.freeze({
				name: index.indexDescriptor,
				searchField: index.searchField,
				filterFields: Object.freeze([...index.filterFields].sort()),
				staged: index.staged,
			}),
		),
		capturedIndexes: captured.indexes.map((index) => ({
			name: index.indexDescriptor,
			fields: [...index.fields],
		})),
	}
}

function assertActiveIndexes(tier: Pick<StoredTier, 'capturedIndexes'>): void {
	if (tier.capturedIndexes.some((index) => index.fields.length === 0))
		throw new Error('Invalid empty active index')
}

/** The stored tier alone: native and stored preflight, export, stored normalization, indexes. */
function captureStoredTier(
	name: string,
	table: RelationTable,
	nativeTable: TableDefinition,
): StoredCapture {
	const schema = table.schema
	const exported = exportStored(nativeTable)
	const tier = {
		...normalizeStored(name, schema, exported.documentType),
		...captureIndexes(exported),
		schema,
	}
	assertActiveIndexes(tier)
	return tier
}

/** One table's full registration preflight, capture and normalization, in the
 * original check order; run on first use. */
function materializeTable(
	name: string,
	table: RelationTable,
	nativeTable: TableDefinition,
): TableMetadata {
	const schema = table.schema
	const boundary = captureBoundary(table)
	const exported = exportStored(nativeTable)
	const normalized = normalizeTable(name, schema, boundary.dto, exported.documentType)
	return completeTable(table, { ...normalized, ...captureIndexes(exported) }, boundary)
}

/** Completes a table whose stored tier already passed; only DTO-side checks remain. */
function finishTable(name: string, table: RelationTable, stored: StoredCapture): TableMetadata {
	const boundary = captureBoundary(table)
	// Use the same stored schema the stored tier normalized; k records are immutable.
	const { schema, ...tier } = stored
	const dtos = checkDtoBoundary(name, schema, boundary.dto)
	return completeTable(table, { ...tier, branches: attachDtos(tier.branches, dtos) }, boundary)
}

function completeTable(
	table: RelationTable,
	normalized: StoredTier,
	{ dto }: BoundaryCapture,
): TableMetadata {
	assertNativeValidation(nativeJson(dto.validator))
	const fieldGroups: Record<string, readonly string[]> = Object.create(null)
	const groupFields: Record<string, Readonly<Record<string, GenericValidator>>> = Object.create(
		null,
	)
	const definitions = declaredGroups(table)
	const used = new Set<string>()
	const publicBranches: readonly KType[] = dto instanceof KObject ? [dto] : dto.options
	for (const [group, members] of Object.entries(definitions)) {
		if (!group || unsafeNames.includes(group)) throw new Error('Invalid field groups')
		for (const field of members) {
			if (
				!normalized.allFields.has(field) ||
				field.startsWith('_') ||
				used.has(field) ||
				publicBranches.some(
					(branch) => !(branch instanceof KObject) || Object.hasOwn(branch.shape, field),
				)
			)
				throw new Error('Conflicting or incompatible field groups')
			const validators = normalized.branches
				? Object.values(normalized.branches.options)
						.map((branch) => branch.fields[field])
						.filter((validator) => validator !== undefined)
				: [normalized.fields[field]]
			if (
				!validators.every(
					(validator) =>
						sameNative(nativeJson(validator), nativeJson(validators[0])) &&
						validator.isOptional === validators[0].isOptional,
				)
			)
				throw new Error('Conflicting or incompatible field groups')
			used.add(field)
		}
		fieldGroups[group] = Object.freeze([...members].sort())
		for (const [tag, fields] of normalized.branches
			? Object.entries(normalized.branches.options).map(
					([tag, branch]) => [tag, branch.fields] as const,
				)
			: [[null, normalized.fields] as const]) {
			groupFields[JSON.stringify([group, tag])] = Object.freeze(
				Object.fromEntries(
					members
						.filter((field) => Object.hasOwn(fields, field))
						.map((field) => [field, fields[field]]),
				),
			)
		}
	}
	assertActiveIndexes(normalized)
	const { capturedIndexes, searchIndexList, fields, branches, allFields } = normalized
	// The first locale-aware comparison loads collation data (~4 ms without JIT);
	// only identity, snapshots and the engine need these orders.
	let indexes: { name: string; fields: string[] }[] | undefined
	let searchIndexes: readonly SearchIndexMetadata[] | undefined
	const metadata: TableMetadata = {
		fields,
		allFields,
		capturedIndexes,
		searchIndexList,
		get indexes() {
			return (indexes ??= [...capturedIndexes].sort((a, b) => a.name.localeCompare(b.name)))
		},
		get searchIndexes() {
			return (searchIndexes ??= Object.freeze(
				[...searchIndexList].sort((a, b) => a.name.localeCompare(b.name)),
			))
		},
		dto,
		fieldGroups: Object.freeze(fieldGroups),
		groupFields: Object.freeze(groupFields),
		groupSchemas: new Map(),
	}
	if (branches) metadata.branches = branches
	return metadata
}

function streamTable(data: TableMetadata): TableDefinition {
	const table: TableDefinition = defineTable({})
	for (const index of data.indexes) {
		const [first, ...rest] = index.fields
		if (first === undefined) throw new Error('Invalid empty active index')
		table.index(index.name, [first, ...rest])
	}
	const indexes = Object.getOwnPropertyDescriptor(table, 'indexes')!.value
	for (const index of indexes) {
		Object.freeze(index.fields)
		Object.freeze(index)
	}
	Object.freeze(indexes)
	Object.freeze(table)
	return table
}

interface NativeSkeleton {
	/** Every stored and system field name, for name-collision checks. */
	fields: readonly string[]
	/** Names `r.<table>` exposes: all fields, or a variant's common fields. */
	common: readonly string[]
	variant: boolean
	discriminator?: string
	branches?: readonly (readonly [string, readonly string[]])[]
}
/** Field names of an object or variant table from its `k` schema, without building any native
 * validator for an object table. A variant table compares its branch fields natively, as
 * normalizeStored does, for the common-field rule. Anything unexpected returns undefined, and the
 * table then materializes when its references are first requested.
 */
function schemaSkeleton(table: RelationTable): NativeSkeleton | undefined {
	const system = ['_id', '_creationTime']
	const schema = table.schema
	if (schema instanceof KObject) {
		const names = [...new Set([...Object.keys(schema.shape), ...system])]
		return { fields: names, common: names, variant: false }
	}
	if (!(schema instanceof KDiscriminatedUnion)) return undefined
	const discriminator = schema.discriminator
	const branches: (readonly [string, readonly string[]])[] = []
	const objects: KObject<any>[] = []
	for (const option of optionsOf(schema)) {
		if (!(option instanceof KObject)) return undefined
		const tag = literalOf(option.shape[discriminator])
		if (tag === undefined) return undefined
		objects.push(option)
		branches.push([tag, [...new Set([...Object.keys(option.shape), ...system])]])
	}
	if (!objects.length) return undefined
	// The common fields compare branch validators natively, so they are computed only when
	// `r.<table>` is first read; branch scopes and name checks need field names alone.
	const common = once(() => {
		const stored = objects.map((option) => {
			const { _id, _creationTime, ...fields } = option.validator.fields
			return fields
		})
		// Mirrors normalizeTable: system fields are identical in every branch.
		return [
			...new Set([
				...Object.keys(stored[0]).filter(
					(key) =>
						stored.every((member) => Object.hasOwn(member, key)) &&
						(key === discriminator ||
							stored.every((member) => commonCompatible(member[key], stored[0][key]))),
				),
				...system,
			]),
		]
	})
	return {
		fields: [...new Set(branches.flatMap(([, fields]) => fields))],
		get common() {
			return common()
		},
		variant: true,
		discriminator,
		branches,
	}
}

function once<T>(compute: () => T): () => T {
	let result: { value: T } | { error: unknown } | undefined
	return () => {
		if (!result)
			try {
				result = { value: compute() }
			} catch (error) {
				result = { error }
			}
		if ('error' in result) throw result.error
		return result.value
	}
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Registration preflight inspects descriptors before parsing can invoke caller getters; typed parsing follows immediately.
function assertGroupData(value: unknown, depth = 0): void {
	if (depth > 16) throw new Error('Invalid field groups')
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Descriptor preflight must distinguish primitive leaves without invoking caller-owned accessors.
	if (value === null || typeof value !== 'object') return
	const prototype = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype)
		throw new Error('Invalid field groups')
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Own keys are classified by representation before any value is read.
		if (typeof key !== 'string' || !('value' in descriptor)) throw new Error('Invalid field groups')
		assertGroupData(descriptor.value, depth + 1)
	}
}

function assertGroups(
	registry: RegistryMetadata,
	table: string,
	input: GroupSelection,
): GroupSelection {
	assertGroupData(input)
	function visit(table: string, input: GroupSelection, depth: number): GroupSelection {
		const parsed = groupSelection()['~parseStrict'](input)
		const data = registry.metadata[table]
		if (!data) throw new Error('Unknown query table')
		for (const name of Object.keys(parsed.fieldGroups ?? {}))
			if (!Object.hasOwn(data.fieldGroups, name)) throw new Error('Unknown field group')
		const relations: Record<string, GroupSelection> = {}
		for (const [name, nested] of Object.entries(parsed.relations ?? {})) {
			const edge = registry.declarations[table]?.[name]
			if (!edge || depth >= 4) throw new Error('Invalid field group relation')
			// SAFETY: the recursive visitor validates each unknown node before using it.
			relations[name] = visit(edge.target, nested as GroupSelection, depth + 1)
		}
		return Object.freeze({
			fieldGroups: Object.freeze(parsed.fieldGroups ?? {}),
			relations: Object.freeze(relations),
		})
	}
	return visit(table, input, 0)
}

function groupValidators(
	data: TableMetadata,
	groups: readonly string[],
	modes?: GroupSelection['fieldGroups'],
	tag?: string,
): FieldSchemas {
	const fields: FieldSchemas = {}
	for (const name of groups) {
		const key = JSON.stringify([name, tag ?? null])
		if (!Object.hasOwn(data.groupFields, key)) throw new Error('Unknown field group')
		let schema = data.groupSchemas.get(key)
		if (!schema) {
			schema = kObjectFromNative(data.groupFields[key])
			data.groupSchemas.set(key, schema)
		}
		for (const [field, validator] of Object.entries<KType>(schema.shape))
			fields[field] = modes?.[name] === 'if-permitted' ? schemaOf(validator).optional() : validator
	}
	return fields
}

function scalarValidator(validator: GenericValidator): boolean {
	return (
		['id', 'string', 'float64', 'int64', 'boolean', 'null', 'literal'].includes(validator.kind) ||
		(validator.kind === 'union' && validator.members.every(scalarValidator))
	)
}

function assertSelection(selection: SelectionMask): void {
	const pending: {
		value: SelectionMask
		depth: number
		ancestors: readonly SelectionMask[]
	}[] = [{ value: selection, depth: 0, ancestors: [] }]
	let nodes = 0
	while (pending.length) {
		const { value, depth, ancestors } = pending.pop()!
		if (++nodes > 256 || depth > 4 || ancestors.includes(value))
			throw new Error('Selection cycle or depth/node budget exceeded')
		const prototype = Object.getPrototypeOf(value)
		if (prototype !== Object.prototype && prototype !== null) throw new Error('Invalid selection')
		const keys = Reflect.ownKeys(value)
		if (keys.length + nodes + pending.length > 256)
			throw new Error('Selection node budget exceeded')
		for (const key of keys) {
			const property = Object.getOwnPropertyDescriptor(value, key)!
			if (!property.enumerable || !('value' in property) || String(key) !== key)
				throw new Error('Invalid selection property')
			if (property.value !== true)
				pending.push({
					value: property.value,
					depth: depth + 1,
					ancestors: [...ancestors, value],
				})
			else if (++nodes > 256) throw new Error('Selection node budget exceeded')
		}
	}
}
function base(leg: Leg): AnyField {
	return 'base' in leg ? leg.base : leg
}
function makeEdge(
	target: string,
	cardinality: 'one' | 'many',
	spec: { from: Leg; to: Leg },
	own: Set<AnyField>,
): AnyEdge {
	for (const leg of [spec.from, spec.to]) {
		if (!own.has(base(leg)) || ('base' in leg && (!throughRefs.has(leg) || !own.has(leg.junction))))
			throw new Error('Foreign registry or invalid field reference')
	}
	if (base(spec.to).table !== target) throw new Error('Wrong relation target table')
	const result: AnyEdge = Object.freeze({
		[edgeBrand]: true as const,
		source: base(spec.from).table,
		target,
		cardinality,
		from: spec.from,
		to: spec.to,
		sourceGuard: base(spec.from).guard,
		targetGuard: base(spec.to).guard,
		junctionGuard: junctionGuard(spec.from, spec.to),
		sourceMember: memberRefs.get(base(spec.from)),
		targetMember: memberRefs.get(base(spec.to)),
	})
	edgeRefs.add(result)
	return result
}
function junctionGuard(from: Leg, to: Leg): RelationGuard | undefined {
	const left = 'base' in from ? from.junction.guard : undefined
	const right = 'base' in to ? to.junction.guard : undefined
	if (left && right && (left.discriminator !== right.discriminator || left.tag !== right.tag))
		throw new Error('Contradictory junction scopes')
	return left ?? right
}
function nativeIdMembers(validator: GenericValidator): string[] | null {
	if (validator.kind === 'id') return [validator.tableName]
	if (validator.kind === 'null') return []
	if (validator.kind !== 'union') return null
	const members = validator.members.map(nativeIdMembers)
	return members.some((member) => member === null)
		? null
		: [...new Set(members.flatMap((member) => member!))].sort()
}
function compatible(left: GenericValidator, right: GenericValidator): boolean {
	const leftDomain = domain(left)
	return leftDomain.length > 0 && JSON.stringify(leftDomain) === JSON.stringify(domain(right))
}
function domain(validator: GenericValidator): string[] {
	if (validator.kind === 'union') return [...new Set(validator.members.flatMap(domain))].sort()
	if (validator.kind === 'null') return []
	if (!['id', 'string', 'float64', 'int64', 'boolean', 'literal'].includes(validator.kind))
		throw new Error('Unsupported relation field kind')
	return [JSON.stringify(nativeJson(validator))]
}
/** Structural leg checks run when the registry initializes. */
function assertPathLegs(edge: AnyEdge): void {
	const from = edge.from
	const to = edge.to
	if ('base' in from !== 'base' in to) throw new Error('Both relation legs must use through')
	if ('base' in from && 'base' in to && from.junction.table !== to.junction.table)
		throw new Error('Different junction tables')
}
/** Field-type and index checks; these run on first use of the edge's source table
 * and need only the stored tier of the tables they reach. */
function validatePath(edge: AnyEdge, stored: (table: string) => StoredTier): void {
	const from = edge.from
	const to = edge.to
	assertPathLegs(edge)
	if ('base' in from && 'base' in to) {
		throughChecks.get(from)!()
		throughChecks.get(to)!()
		requireIndex(
			stored(from.junction.table),
			from.junction.table,
			from.junction.field,
			edge.junctionGuard,
		)
		requireIndex(stored(edge.target), edge.target, to.base.field, edge.targetGuard)
		return
	}
	if (!compatible(refs.get(base(from))!(), refs.get(base(to))!()))
		throw new Error('Incompatible relation field types')
	requireIndex(stored(edge.target), edge.target, base(to).field, edge.targetGuard)
}
function requireIndex(
	data: Pick<StoredTier, 'capturedIndexes'>,
	table: string,
	field: string,
	guard?: RelationGuard,
): void {
	if (
		field !== '_id' &&
		!data.capturedIndexes.some((index) => {
			const position = index.fields.indexOf(field)
			return (
				position >= 0 &&
				index.fields.slice(0, position).every((key) => key === guard?.discriminator)
			)
		})
	)
		throw new Error(
			`No active index begins with or has a guarded prefix for "${table}.${field}"` +
				(data.capturedIndexes.length
					? `; "${table}" has ${data.capturedIndexes.map((index) => `${index.name}(${index.fields})`).join(', ')} in this bundle`
					: `: table "${table}" has no indexes registered in this bundle; the module declaring them may not be imported`),
		)
}
function legTables(leg: Leg): string[] {
	return 'base' in leg ? [leg.base.table, leg.junction.table] : [leg.table]
}
function serializeLeg(leg: Leg): unknown[] {
	return 'base' in leg
		? [
				leg.base.table,
				leg.base.field,
				leg.base.guard ?? null,
				leg.junction.table,
				leg.junction.field,
				leg.junction.guard ?? null,
			]
		: memberRefs.has(leg)
			? [leg.table, leg.field, leg.guard ?? null, memberRefs.get(leg)]
			: [leg.table, leg.field, leg.guard ?? null]
}
/** Validate selected scalar kinds now, in the same order the predicate compiler visits them. */
function assertFilterScalar(validator: GenericValidator): void {
	if (validator.kind === 'union') {
		for (const member of validator.members) assertFilterScalar(member)
	} else if (!scalarValidator(validator))
		throw new Error(`Unsupported scalar filter kind "${validator.kind}"`)
}

function filterGrammar(
	registry: RegistryMetadata,
	table: string,
	selection: SelectionMask,
	depth: number = 0,
	tag?: string,
): FilterGrammar {
	const fields: FieldSchemas = {}
	const relations: FilterGrammar['relations'] = {}
	const data = registry.metadata[table]
	const variants: Record<string, FilterGrammar> = {}
	for (const [key, mask] of Object.entries(selection)) {
		if (key === 'variants' && mask !== true && data.branches && tag === undefined) {
			if (depth >= 4) throw new Error('Invalid variant selection')
			for (const [tag, selected] of Object.entries(mask)) {
				if (!Object.hasOwn(data.branches.options, tag) || selected === true)
					throw new Error('Unknown variant filter selection')
				const common = Object.fromEntries(
					Object.entries(selection).filter(([key]) => key !== 'variants'),
				)
				variants[tag] = filterGrammar(registry, table, { ...common, ...selected }, depth + 1, tag)
			}
			continue
		}
		const validator = (tag === undefined ? data.fields : data.branches!.options[tag].fields)[key]
		const edge = registry.declarations[table]?.[key]
		if (mask === true && validator) {
			assertFilterScalar(validator)
			deferFilterField(fields, key, () => schemaOf(scalarPredicateSchema(validator)).optional())
		} else if (mask !== true && edge && depth < 4)
			relations[key] = {
				cardinality: edge.cardinality,
				target: filterGrammar(registry, edge.target, mask, depth + 1),
			}
		else throw new Error(`Invalid relation filter selection "${table}.${key}"`)
	}
	return {
		fields,
		relations,
		variants:
			data.branches && tag === undefined
				? { discriminator: data.branches.discriminator, options: variants }
				: undefined,
	}
}
function rowSchema(
	registry: RegistryMetadata,
	table: string,
	selection: SelectionMask,
	depth: number = 0,
	groups: GroupSelection = {},
): KType {
	const relationFields: Record<string, KType> = {}
	for (const [name, mask] of Object.entries(selection)) {
		const edge = registry.declarations[table]?.[name]
		if (!edge || depth >= 4) throw new Error(`Unknown or too deep relation "${table}.${name}"`)
		let target = rowSchema(
			registry,
			edge.target,
			mask === true ? {} : mask,
			depth + 1,
			groups.relations?.[name],
		)
		if (edge.targetGuard) {
			if (!(target instanceof KDiscriminatedUnion)) throw new Error('Invalid target scope')
			const guard = edge.targetGuard
			target = optionsOf(target).find(
				(option) =>
					option instanceof KObject && literalOf(option.shape[guard.discriminator]) === guard.tag,
			)!
		}
		relationFields[name] =
			edge.cardinality === 'one' ? schemaOf(target).nullable() : pageResult(target)
	}
	const data = registry.metadata[table]
	const dto = data.dto
	function compose(dto: KObject<any>, tag?: string) {
		const selected = { ...relationFields }
		for (const name of Object.keys(selected)) {
			const edge = registry.declarations[table][name]
			if (edge.sourceGuard && tag !== edge.sourceGuard.tag && edge.cardinality === 'one')
				selected[name] = k.null()
		}
		return dto.extend({
			...groupValidators(data, Object.keys(groups.fieldGroups ?? {}), groups.fieldGroups, tag),
			...selected,
		})
	}
	if (data.branches) {
		if (!(dto instanceof KDiscriminatedUnion)) throw new Error('Invalid variant DTO')
		const options = optionsOf(dto).map((option) => {
			if (!(option instanceof KObject)) throw new Error('Invalid variant DTO')
			const tag = literalOf(option.shape[data.branches!.discriminator])
			if (tag === undefined) throw new Error('Invalid variant tag')
			return compose(option, tag)
		})
		const [first, ...rest] = options
		return k.discriminatedUnion(data.branches.discriminator, [first, ...rest])
	}
	if (!(dto instanceof KObject)) throw new Error('Expected object DTO')
	return compose(dto)
}

function normalizeTable(
	name: string,
	schema: RelationTable['schema'],
	dto: BoundaryCapture['dto'],
	document: ValidatorJSON,
): Pick<TableMetadata, 'fields' | 'branches' | 'allFields'> {
	const dtos = checkDtoBoundary(name, schema, dto)
	const stored = normalizeStored(name, schema, document)
	return { ...stored, branches: attachDtos(stored.branches, dtos) }
}
/** Boundary-kind agreement between the stored schema and the DTO. Returns the
 * DTO variant branches, which normalization attaches to the stored branches. */
function checkDtoBoundary(
	name: string,
	schema: RelationTable['schema'],
	dto: BoundaryCapture['dto'],
): VariantBranches | undefined {
	if (schema instanceof KObject && dto instanceof KObject) return undefined
	if (!(schema instanceof KDiscriminatedUnion) || !(dto instanceof KDiscriminatedUnion))
		throw new Error(`Expected matching discriminated union boundaries "${name}"`)
	const discriminator = schema.discriminator
	if (dto.discriminator !== discriminator) throw new Error('DTO discriminator mismatch')
	const documents = variantOptions(schema, discriminator),
		dtos = variantOptions(dto, discriminator)
	if (Object.keys(documents).sort().join('\0') !== Object.keys(dtos).sort().join('\0'))
		throw new Error('DTO variant tags mismatch')
	return dtos
}
/** Captured DTO branch objects by tag. */
type VariantBranches = Readonly<Record<string, KObject<any>>>
function attachDtos(
	branches: TableMetadata['branches'],
	dtos: VariantBranches | undefined,
): TableMetadata['branches'] {
	if (!branches) return undefined
	const options: NonNullable<TableMetadata['branches']>['options'] = Object.create(null)
	for (const [tag, branch] of Object.entries(branches.options))
		options[tag] = { fields: branch.fields, dto: dtos?.[tag] }
	return { discriminator: branches.discriminator, options }
}
function variantOptions(
	union: KDiscriminatedUnion<string, any>,
	discriminator: string,
): Record<string, KObject<any>> {
	const result: Record<string, KObject<any>> = Object.create(null)
	for (const option of optionsOf(union)) {
		if (!(option instanceof KObject)) throw new Error('Variant branches must be objects')
		const tag = literalOf(option.shape[discriminator])
		if (tag === undefined || Object.hasOwn(result, tag))
			throw new Error('Variant tags must be unique required string literals')
		result[tag] = option
	}
	if (Object.keys(result).length === 0) throw new Error('Expected at least one variant branch')
	return result
}
/** Stored fields from the stored schema, checked against the native document. */
function normalizeStored(
	name: string,
	schema: RelationTable['schema'],
	document: ValidatorJSON,
): Pick<TableMetadata, 'fields' | 'branches' | 'allFields'> {
	if (schema instanceof KObject) {
		const fields = schema.validator.fields
		assertStoredDocument(name, fields, document)
		return { fields, allFields: new Set(Object.keys(fields)) }
	}
	if (!(schema instanceof KDiscriminatedUnion))
		throw new Error(`Expected matching discriminated union boundaries "${name}"`)
	const discriminator = schema.discriminator
	const documents = variantOptions(schema, discriminator)
	const branches: NonNullable<TableMetadata['branches']> = {
		discriminator,
		options: Object.create(null),
	}
	const stored: GenericValidator[] = []
	for (const [tag, object] of Object.entries(documents)) {
		const fields = object.validator.fields
		const { _id, _creationTime, ...storage } = fields
		// The union comparison below checks each branch's stored fields.
		assertSystemFields(name, fields)
		stored.push(v.object(storage))
		branches.options[tag] = { fields }
	}
	if (!sameNative(document, nativeJson(v.union(...stored))))
		throw new Error(`Native stored document disagrees with boundary "${name}"`)
	const members = Object.values(branches.options).map((branch) => branch.fields)
	const fields: Record<string, GenericValidator> = {}
	for (const key of Object.keys(members[0])) {
		if (!members.every((member) => Object.hasOwn(member, key))) continue
		if (
			key !== discriminator &&
			!members.every((member) => commonCompatible(member[key], members[0][key]))
		)
			continue
		const validators = members.map((member) => member[key])
		const union = v.union(...validators)
		fields[key] = validators.some((validator) => validator.isOptional === 'optional')
			? v.optional(union)
			: union
	}
	return {
		fields,
		branches,
		allFields: new Set(members.flatMap((member) => Object.keys(member))),
	}
}
function commonCompatible(left: GenericValidator, right: GenericValidator): boolean {
	try {
		return compatible(left, right)
	} catch {
		return sameNative(nativeJson(left), nativeJson(right))
	}
}

interface NativeTableExport {
	indexes: { indexDescriptor: string; fields: string[] }[]
	documentType: ValidatorJSON
}
// Capture the installed peer's prototypes before accepting caller-owned instances.
// Native json getters are trusted only on these prototypes; own accessors and
// custom prototypes fail closed without evaluating them.
const nativePrototypes = new Map<object, PropertyDescriptorMap>()
for (const sample of [
	defineTable(v.object({})),
	v.id('sample'),
	v.null(),
	v.number(),
	v.int64(),
	v.commitTs(),
	v.boolean(),
	v.string(),
	v.bytes(),
	v.any(),
	v.object({}),
	v.literal('sample'),
	v.array(v.string()),
	v.record(v.string(), v.string()),
	v.union(v.string(), v.null()),
]) {
	let prototype = Object.getPrototypeOf(sample)
	while (prototype && prototype !== Object.prototype) {
		if (!nativePrototypes.has(prototype))
			nativePrototypes.set(prototype, Object.getOwnPropertyDescriptors(prototype))
		prototype = Object.getPrototypeOf(prototype)
	}
}

/** Registration-only descriptor preflight; caller accessors are never invoked. */
function preflightNative(table: TableDefinition): void {
	const seen = new Set<object>()
	const active = new Set<object>()
	// oxlint-disable-next-line anti-slop/no-object-parameters -- This descriptor-only boundary admits arbitrary native graph nodes without invoking them.
	function visit(object: object, depth: number, trusted = false): void {
		if (active.has(object)) throw new Error('Unsupported cyclic native schema')
		if (seen.has(object)) return
		if (depth > 64 || seen.size >= 8192) throw new Error('Native schema graph budget exceeded')
		seen.add(object)
		active.add(object)
		const prototype = Object.getPrototypeOf(object)
		const inherited = prototype && nativePrototypes.get(prototype)
		if (
			prototype !== null &&
			prototype !== Object.prototype &&
			prototype !== Array.prototype &&
			!inherited
		)
			throw new Error('Unsupported native schema prototype')
		if (Object.getOwnPropertySymbols(object).length)
			throw new Error('Unsupported native schema symbol')
		const keys = Object.getOwnPropertyNames(object)
		const values = keys.map((key) => Object.getOwnPropertyDescriptor(object, key)!)
		if (
			!trusted &&
			values.some((property) => !('value' in property) || property.value instanceof Function)
		)
			throw new Error('Unsupported native schema accessor or method')
		if (inherited) {
			// Compare the trusted prototype before any native export can invoke it.
			const currentKeys = Object.getOwnPropertyNames(prototype)
			if (
				currentKeys.length !== Object.getOwnPropertyNames(inherited).length ||
				currentKeys.some((key) => {
					const current = Object.getOwnPropertyDescriptor(prototype, key)!
					const before = Object.getOwnPropertyDescriptor(inherited, key)?.value
					return (
						!before ||
						!Object.is(current.value, before.value) ||
						current.get !== before.get ||
						current.set !== before.set
					)
				})
			)
				throw new Error('Unsupported native schema prototype mutation')
			visit(prototype, depth + 1, true)
		}
		if (!trusted)
			for (const property of values) {
				if (property.value !== null && Object(property.value) === property.value)
					visit(property.value, depth + 1)
			}
		active.delete(object)
	}
	visit(table, 0)
}

function nativeTableExport(table: TableDefinition): NativeTableExport {
	// SAFETY: Convex exposes export at runtime but strips its internal signature from declarations.
	return (table as TableDefinition & { export(): NativeTableExport }).export()
}
function nativeJson(validator: GenericValidator): ValidatorJSON {
	// SAFETY: native validators expose converter metadata at runtime; Convex strips json from declarations.
	return (validator as GenericValidator & { json: ValidatorJSON }).json
}

function assertNativeValidation(value: JSONValue): void {
	if (value === null || Object(value) !== value) return
	// SAFETY: native converter metadata contains only JSON containers and primitives.
	const container = value as { [key: string]: JSONValue }
	if (container.type === 'any') throw new Error('Unsupported native validation form')
	for (const child of Object.values(container)) assertNativeValidation(child)
}

function assertStoredDocument(
	table: string,
	fields: Record<string, GenericValidator>,
	document: ValidatorJSON,
): void {
	const { _id, _creationTime, ...stored } = fields
	assertSystemFields(table, fields)
	if (!sameNative(document, nativeJson(v.object(stored))))
		throw new Error(`Native stored document disagrees with boundary "${table}"`)
}
function assertSystemFields(table: string, fields: Record<string, GenericValidator>): void {
	const { _id, _creationTime } = fields
	if (
		!_id ||
		!_creationTime ||
		!sameNative(nativeJson(_id), nativeJson(v.id(table))) ||
		!sameNative(nativeJson(_creationTime), nativeJson(v.number())) ||
		_id.isOptional !== 'required' ||
		_creationTime.isOptional !== 'required'
	)
		throw new Error(`Native stored document disagrees with boundary "${table}"`)
}

function snapshotTable(data: TableMetadata): RelationTableMetadata {
	const fields: Record<string, RelationFieldMetadata> = {}
	for (const [field, validator] of Object.entries(data.fields))
		fields[field] = Object.freeze({
			kind: validator.kind,
			optional: validator.isOptional === 'optional',
			nullable: hasNull(validator),
			idTables: Object.freeze(idTables(validator)),
			native: frozenNative(nativeJson(validator)),
		})
	return Object.freeze({
		fieldGroups: data.fieldGroups,
		searchIndexes: data.searchIndexes,
		fields: Object.freeze(fields),
		variant: data.branches
			? Object.freeze({
					discriminator: data.branches.discriminator,
					tags: Object.freeze(Object.keys(data.branches.options)),
				})
			: undefined,
		indexes: Object.freeze(
			data.indexes.map((index) =>
				Object.freeze({
					name: index.name,
					fields: Object.freeze([...index.fields]),
				}),
			),
		),
	})
}
function hasNull(validator: GenericValidator): boolean {
	return (
		validator.kind === 'null' || (validator.kind === 'union' && validator.members.some(hasNull))
	)
}
function idTables(validator: GenericValidator): string[] {
	return validator.kind === 'id'
		? [validator.tableName]
		: validator.kind === 'union'
			? [...new Set(validator.members.flatMap(idTables))].sort()
			: []
}
function frozenNative(native: ValidatorJSON): Readonly<ValidatorJSON> {
	const snapshot = structuredClone(native)
	const pending: JSONValue[] = [snapshot]
	while (pending.length) {
		const next = pending.pop()!
		if (Object(next) !== next) continue
		// SAFETY: native JSON metadata contains ordinary arrays/objects; the boxing test excludes primitives.
		const container = next as JSONValue[] | { [key: string]: JSONValue }
		Object.freeze(container)
		pending.push(...Object.values(container))
	}
	return snapshot
}

// oxlint-disable-next-line anti-slop/no-unknown-returns -- The field-group view forwards any member unchanged.
function memberOf(target: RelationTable, key: PropertyKey): unknown {
	// oxlint-disable-next-line anti-slop/no-reflect-get -- The table itself is the receiver, so its private state stays reachable.
	return Reflect.get(target, key, target)
}

/** The options of a discriminated union schema, as `k` records. */
function optionsOf(union: KType): readonly KType[] {
	// SAFETY: callers pass k.discriminatedUnion records, whose options are k schemas.
	return (union as KDiscriminatedUnion<string, readonly KType[]>).options
}

/** A table export's index lists, read with unknown export keys stripped. */
const indexExport = once(() => {
	const searchIndex = k
		.object({
			indexDescriptor: k.string(),
			searchField: k.string(),
			filterFields: k.array(k.string()),
		})
		.strip()
	return k
		.object({
			searchIndexes: k.array(searchIndex),
			stagedSearchIndexes: k.array(searchIndex),
			indexes: k.array(
				k.object({ indexDescriptor: k.string(), fields: k.array(k.string()) }).strip(),
			),
		})
		.strip()
})

const groupDefinitions = once(() => k.record(k.string(), k.array(k.string()).min(1)))

/** A table's own field-group data, read by descriptor so no caller accessor runs. */
function declaredGroups(table: RelationTable): Readonly<Record<string, string[]>> {
	const descriptor = Object.getOwnPropertyDescriptor(table, 'fieldGroups')
	if ((!descriptor && 'fieldGroups' in table) || (descriptor && !('value' in descriptor)))
		throw new Error('Invalid field groups')
	const declared: unknown = descriptor?.value ?? {}
	assertGroupData(declared)
	return groupDefinitions()['~parseStrict'](declared)
}

const groupSelection = once(() =>
	k.strictObject({
		fieldGroups: k.record(k.string(), k.enum(['required', 'if-permitted'])).optional(),
		relations: k.record(k.string(), k.any()).optional(),
	}),
)

/** Ops that change a value; a DTO only validates. */
const VALUE_CHANGING_OPS: ReadonlySet<string> = new Set([
	'default',
	'trim',
	'lower',
	'upper',
	'overwrite',
	'transform',
	'pipe',
	'catch',
	'strip',
])

/** Whether a schema only validates, at every depth. */
function valuePreserving(schema: KType): boolean {
	// The same transform, pipe and catch detection ordinary table fields use, at any depth.
	if (containsTransform(schema)) return false
	let current = schema
	while (current.prev !== null) {
		if (VALUE_CHANGING_OPS.has(current.op)) return false
		current = schemaOf(current.prev)
	}
	switch (current.op) {
		case 'object':
			return Object.values(objectFieldsOf(current)).every(valuePreserving)
		case 'array':
			return valuePreserving(schemaOf(current.arg))
		case 'record':
		case 'union':
			return membersOf(current).every(valuePreserving)
		case 'discriminatedUnion':
			return optionsOf(schemaOf(current)).every(valuePreserving)
		default:
			return true
	}
}

/** The string value of a bare `k.literal('...')` field (a description may sit on it). */
function literalOf(field: KType | undefined): string | undefined {
	let current = field
	while (current && current.prev !== null) {
		if (current.op !== 'describe') return undefined
		current = schemaOf(current.prev)
	}
	if (current?.op !== 'literal') return undefined
	const value = current.arg
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- A literal root stores its value as the record argument.
	return typeof value === 'string' ? value : undefined
}

/** The DTO branch whose literal tag equals the row's discriminator. */
function projectionBranch(
	projection: KDiscriminatedUnion<string, any>,
	discriminator: string,
	row: Record<string, Value>,
): KType | undefined {
	return optionsOf(projection).find(
		(option) =>
			option instanceof KObject && literalOf(option.shape[discriminator]) === row[discriminator],
	)
}

/**
 * The `k` schema a stored native validator describes, for whole stored fields (field groups and
 * variant branch documents). Numbers are finite, as v1's conversion required.
 */
function kFromNative(validator: GenericValidator): KType {
	const required = requiredFromNative(validator)
	return validator.isOptional === 'optional' ? schemaOf(required).optional() : required
}

function requiredFromNative(validator: GenericValidator): KType {
	switch (validator.kind) {
		case 'id':
			return k.id(validator.tableName)
		case 'string':
			return k.string()
		case 'float64':
			return k.number().refine(Number.isFinite, 'Invalid input: expected a finite number')
		case 'int64':
			return k.int64()
		case 'boolean':
			return k.boolean()
		case 'null':
			return k.null()
		case 'bytes':
			return k.bytes()
		case 'any':
			return k.any()
		case 'literal':
			return k.literal(validator.value)
		case 'array':
			return k.array(kFromNative(validator.element))
		case 'record':
			return k.record(
				// SAFETY: a native record key validator is a string kind, so its k schema is a record key.
				schemaOf(kFromNative(validator.key)) as KObjectKey,
				kFromNative(validator.value),
			)
		case 'object':
			return kObjectFromNative(validator.fields)
		case 'union':
			return unionOf(validator.members.map(kFromNative))
		default:
			throw new Error(`Unsupported stored field kind "${validator.kind}"`)
	}
}

function kObjectFromNative(fields: Readonly<Record<string, GenericValidator>>): KObject<any> {
	const out: Record<string, KType> = {}
	for (const [key, validator] of Object.entries(fields)) out[key] = kFromNative(validator)
	return k.strictObject(out)
}

type KObjectKey = Parameters<typeof k.record>[0]

function objectFieldsOf(root: KType): Readonly<Record<string, KType>> {
	// SAFETY: k.object stores its field map as the root argument.
	return root.arg as Readonly<Record<string, KType>>
}

function membersOf(root: KType): readonly KType[] {
	// SAFETY: k.record stores its key and value schemas, and k.union its members, as the root argument.
	return root.arg as readonly KType[]
}

function schemaOf(schema: KType | KType['prev'] | KType['arg']): KSchema<any, any, any, any, any> {
	// SAFETY: every KType at runtime is a KSchema record created by a k factory.
	return schema as KSchema<any, any, any, any, any>
}
