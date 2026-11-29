/* oxlint-disable anti-slop/no-unknown-parameters -- Filters and generated metadata cross an untrusted runtime boundary and are parsed before evaluation. */
import {
	v,
	jsonToConvex,
	compareValues,
	type GenericValidator,
	type ValidatorJSON,
	type Value,
} from 'convex/values'
import { defineFilterContract, type FilterContract } from './contract'
import { normalizeFilters, type FilterTree } from './filters'
import { evaluateFilter } from './evaluate'
import type { TableMutationMetadata } from '../write'
import type { FilterAst } from './ast'

export type CoverageDefinition = Readonly<{
	format: 1
	eligibility: 'coverage'
	fingerprint: string
	fields: FilterContract<Record<string, GenericValidator>>['native']
	projection: readonly string[]
	order: 'asc' | 'desc'
	table?: string
	indexFields?: readonly string[]
	constraints?: import('convex/values').JSONValue
}>
type ExactDefinition = Readonly<{ fingerprint: string; eligibility?: 'exact' | 'opaque' }>
declare const generatedManifest: unique symbol
const trustedManifests = new WeakSet<object>()
export type GeneratedSyncManifest = Readonly<
	Record<string, CoverageDefinition | ExactDefinition | TableMutationMetadata>
> & { readonly [generatedManifest]: true }
export type SyncManifest = Readonly<Record<string, ExactDefinition>> | GeneratedSyncManifest
export type SyncPreview<R extends object = Record<string, Value>> = Readonly<{
	coverage: 'complete' | 'partial'
	rows: readonly R[]
}>

/** Trust only generated metadata from server-owned browseQuery definitions. Handwritten use bypasses eligibility. */
export function unsafeTrustGeneratedSyncManifest<
	const M extends Readonly<
		Record<string, CoverageDefinition | ExactDefinition | TableMutationMetadata>
	>,
>(manifest: M): M & GeneratedSyncManifest {
	const trusted = freeze(structuredClone(manifest))
	trustedManifests.add(trusted)
	// SAFETY: this explicitly named boundary is the only way to certify serialized constructor metadata.
	return trusted as M & GeneratedSyncManifest
}

/** Internal runtime counterpart to the nominal generated-manifest type. */
export function isTrustedSyncManifest(manifest: SyncManifest): boolean {
	return trustedManifests.has(manifest)
}
/** Conservative containment; absence means unknown and must not publish any rows. */
export function deriveCoverage(
	definition: CoverageDefinition,
	base: unknown,
	target: unknown,
	rows: readonly Record<string, Value>[],
	exhausted: boolean,
): SyncPreview | undefined {
	try {
		const contract = contractFor(definition)
		// SAFETY: bounded scalar contract parsed the supported filter grammar.
		const a = normalizeFilters(contract.schema['~parseStrict'](base ?? {}) as FilterTree)
		// SAFETY: bounded scalar contract parsed the supported filter grammar.
		const b = normalizeFilters(contract.schema['~parseStrict'](target ?? {}) as FilterTree)
		const accessible = new Set(definition.projection)
		if (!visible(a, accessible) || !visible(b, accessible)) return
		const matches = rows.filter((row) => evaluateFilter(b, row, accessible) === true)
		const required = conjunction(a),
			supplied = conjunction(b)
		const contained =
			required !== undefined &&
			supplied !== undefined &&
			required.every((atom) => supplied.some((test) => implies(test, atom)))
		return { coverage: exhausted && contained ? 'complete' : 'partial', rows: matches }
	} catch {
		return
	}
}
function freeze<T>(value: T): T {
	if (Object(value) === value) {
		// SAFETY: boxing equality excluded primitives; traverse own metadata containers.
		for (const child of Object.values(value as object)) freeze(child)
		Object.freeze(value)
	}
	return value
}
const contracts = new WeakMap<CoverageDefinition, ReturnType<typeof defineFilterContract>>()
function contractFor(definition: CoverageDefinition) {
	let contract = contracts.get(definition)
	if (!contract) {
		const fields: Record<string, GenericValidator> = {}
		for (const [name, field] of Object.entries(definition.fields)) {
			const scalar = validatorFor(field.json)
			fields[name] = field.optional ? v.optional(scalar) : scalar
		}
		contract = defineFilterContract(fields)
		contracts.set(definition, contract)
	}
	return contract
}
function validatorFor(json: ValidatorJSON): GenericValidator {
	switch (json.type) {
		case 'string':
			return v.string()
		case 'number':
			return v.number()
		case 'bigint':
			return v.int64()
		case 'boolean':
			return v.boolean()
		case 'null':
			return v.null()
		case 'id':
			return v.id(json.tableName)
		case 'literal': {
			// SAFETY: Convex literal JSON represents only string, numeric, bigint or boolean scalar values.
			return v.literal(jsonToConvex(json.value) as string | number | bigint | boolean)
		}
		case 'union':
			return v.union(...json.value.map(validatorFor))
		default:
			throw new Error('Unsupported generated scalar domain')
	}
}

function visible(ast: FilterAst, projection: ReadonlySet<string>): boolean {
	switch (ast.kind) {
		case 'scalar':
			return projection.has(ast.field)
		case 'and':
		case 'or':
			return ast.children.every((child) => visible(child, projection))
		case 'not':
			return visible(ast.child, projection)
		default:
			return false
	}
}
type Atom = Extract<FilterAst, { kind: 'scalar' }>
function conjunction(ast: FilterAst): Atom[] | undefined {
	if (ast.kind === 'scalar') return [ast]
	if (ast.kind !== 'and') return
	const children = ast.children.map(conjunction)
	return children.some((child) => child === undefined)
		? undefined
		: children.flatMap((child) => child!)
}
function implies(target: Atom, base: Atom): boolean {
	if (target.field !== base.field) return false
	if (target.operator === 'eq' || target.operator === 'in') {
		const values =
			target.operator === 'in' && Array.isArray(target.value) ? target.value : [target.value]
		return values.every((value) => evaluateFilter(base, { [target.field]: value }) === true)
	}
	if (base.operator === 'exists' || target.operator === 'exists')
		return base.operator === target.operator && base.value === target.value
	const lower = (op: string) => op === 'gt' || op === 'gte'
	const upper = (op: string) => op === 'lt' || op === 'lte'
	if (lower(target.operator) && lower(base.operator)) {
		const comparison = compareValues(target.value, base.value)
		return (
			comparison > 0 || (comparison === 0 && (target.operator === 'gt' || base.operator === 'gte'))
		)
	}
	if (upper(target.operator) && upper(base.operator)) {
		const comparison = compareValues(target.value, base.value)
		return (
			comparison < 0 || (comparison === 0 && (target.operator === 'lt' || base.operator === 'lte'))
		)
	}
	return false
}
