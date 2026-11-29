/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Constructor validation and native transaction dispatch are runtime boundaries. */
import {
	mutationGeneric,
	type GenericSchema,
	type SchemaDefinition,
	type DataModelFromSchemaDefinition,
	type GenericMutationCtx,
	type GenericDatabaseWriter,
	type RegisteredMutation,
	type IndexRangeBuilder,
	type GenericDocument,
} from 'convex/server'
import {
	v,
	convexToJson,
	type JSONValue,
	ConvexError,
	type GenericId,
	type Value,
	type GenericValidator,
	type ValidatorJSON,
} from 'convex/values'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { kCustomMutation, type KArgsInput } from '../registration'
import { k, type KFields, type KType } from '../k'
import { hasDeclaredBehaviour } from '../k/parse'
import {
	getRelationMetadata,
	getRelationExecutor,
	type RelationTables,
	type RelationDeclarations,
	type RelationRegistry,
} from '../relations'
import { canonicalConvexBytes } from '../modules/contracts/idempotency'
import { kTable } from '../table'
import { tableWriteValues } from '../modules/table-write'
import { sameNative } from './shared/native-json'
import { digest } from './planner'

/** Keep this table for at least the longest configured replay lifetime. Expired tokens never execute. */
export function syncReceipts() {
	const table = kTable('syncReceipts', {
		scope: k.string(),
		key: k.string(),
		operation: k.string(),
		input: k.string(),
		result: k.string().nullable(),
		expiresAt: k.number(),
	})
	table.table.index('by_scope_key', ['scope', 'key'])
	return table
}

export interface TableMutationMetadata {
	readonly format: 1
	readonly eligibility: 'write'
	readonly fingerprint: string
	readonly table: string
	readonly operation: 'insert' | 'patch' | 'remove'
	readonly fields: readonly string[]
	readonly validators: Readonly<Record<string, { json: ValidatorJSON; optional: boolean }>>
	readonly server: readonly string[]
	readonly constraints: JSONValue
	readonly idArg: string
	readonly lifetimeMs: number
}
const definitions = new WeakMap<object, () => Promise<TableMutationMetadata>>()
export function tableMutationMetadata(endpoint: {
	readonly isMutation: boolean
}): Promise<TableMutationMetadata> | undefined {
	return definitions.get(endpoint)?.()
}
type Replay = { _sync: { key: string; issuedAt: number; clientKey?: string; fingerprint?: string } }
type MutationArgs<
	F extends KFields,
	O extends string,
	N extends string,
	I extends string,
> = KArgsInput<F> & Replay & (O extends 'insert' ? object : { [P in I]: GenericId<N> })
export interface TableMutationDefinition<
	S extends SchemaDefinition<GenericSchema, boolean>,
	T extends RelationTables,
	D extends RelationDeclarations,
	N extends keyof T & string,
	F extends KFields,
	O extends 'insert' | 'patch' | 'remove',
	I extends string,
> {
	schema: S
	relations: RelationRegistry<T, D>
	table: N
	operation: O
	fields: F
	idArg?: I
	/** Kit syncReceipts() table in this same native schema and mutation transaction. */
	receipts: string
	lifetimeMs: number
	constraints?: Readonly<Record<string, Value>>
	/** Only these declared fields can be server-filled; callbacks receive the trusted scope, never client transport metadata. */
	server?: Readonly<Record<string, (scope: string) => Value>>
	context(
		host: GenericMutationCtx<DataModelFromSchemaDefinition<S>>,
		args: Readonly<Omit<MutationArgs<F, O, N, I>, '_sync'>>,
	):
		| Promise<{ db: GenericDatabaseWriter<DataModelFromSchemaDefinition<S>>; scope: string }>
		| { db: GenericDatabaseWriter<DataModelFromSchemaDefinition<S>>; scope: string }
	/** Validation only. No writer, no replacement row or undeclared effects. */
	before?: (args: Readonly<KArgsInput<F>>) => void | Promise<void>
	version?: string
	policyVersion?: string
}

/** One owned native transaction for authorization, a declared table effect and its durable wire receipt. */
export function tableMutation<
	S extends SchemaDefinition<GenericSchema, boolean>,
	const T extends RelationTables,
	const D extends RelationDeclarations,
	N extends keyof T & string,
	const F extends KFields,
	O extends 'insert' | 'patch' | 'remove',
	I extends string = 'id',
>(
	definition: TableMutationDefinition<S, T, D, N, F, O, I>,
): RegisteredMutation<
	'public',
	MutationArgs<F, O, N, I>,
	Promise<O extends 'insert' ? GenericId<N> : null>
> {
	const allowed = new Set([
		'schema',
		'relations',
		'table',
		'operation',
		'fields',
		'idArg',
		'receipts',
		'lifetimeMs',
		'constraints',
		'server',
		'context',
		'before',
		'version',
		'policyVersion',
	])
	for (const name of Object.keys(definition))
		if (!allowed.has(name)) throw new Error(`tableMutation does not support ${name}`)
	const { relations, table, operation, lifetimeMs } = definition
	getRelationExecutor(relations).assertSchema(definition.schema.tables)
	const metadata = getRelationMetadata(relations).tables[table]
	if (!metadata || metadata.variant)
		throw new Error('tableMutation requires a registry-bound non-variant table')
	if (!['insert', 'patch', 'remove'].includes(operation))
		throw new Error('Invalid tableMutation operation')
	if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1)
		throw new Error('lifetimeMs must be a positive safe integer')
	const storage = metadata.fields
	const fields = { ...definition.fields }
	const server = { ...definition.server }
	const constraints = structuredClone(definition.constraints ?? {})
	const idArg = definition.idArg ?? 'id'
	if (
		!/^[A-Za-z][A-Za-z0-9_]*$/.test(idArg) ||
		['constructor', 'prototype'].includes(idArg) ||
		Object.hasOwn(storage, idArg)
	)
		throw new Error('Reserved or ambiguous tableMutation id argument')
	function safe(name: string) {
		if (
			['__proto__', 'constructor', 'prototype', '_sync', '_id', '_creationTime', idArg].includes(
				name,
			)
		)
			throw new Error(`Reserved tableMutation field ${name}`)
		if (!Object.hasOwn(storage, name)) throw new Error(`Unknown tableMutation field ${name}`)
	}
	for (const [name, field] of Object.entries(fields)) {
		safe(name)
		if (hasDeclaredBehaviour(field))
			throw new Error(
				'tableMutation fields require native k validators without transforms or defaults',
			)
		const declared = storage[name].native
		if (!sameNative(json(field.validator), declared))
			throw new Error(`tableMutation field ${name} differs from storage`)
	}
	for (const name of [...Object.keys(server), ...Object.keys(constraints)]) {
		safe(name)
		if (Object.hasOwn(fields, name))
			throw new Error(`tableMutation cannot override predictable field ${name}`)
	}
	if (Object.keys(server).some((name) => Object.hasOwn(constraints, name)))
		throw new Error('Server fields cannot override constraints')
	if (operation === 'remove' && (Object.keys(fields).length || Object.keys(server).length))
		throw new Error('remove cannot declare written fields')
	const description = {
		format: 1 as const,
		eligibility: 'write' as const,
		table,
		operation,
		fields: Object.keys(fields).sort(),
		validators: Object.fromEntries(
			Object.entries(fields).map(([name, field]) => [
				name,
				{ json: json(field.validator), optional: field.validator.isOptional === 'optional' },
			]),
		),
		server: Object.keys(server).sort(),
		constraints: convexToJson(constraints),
		idArg,
		lifetimeMs,
	}
	const semantic = canonicalConvexBytes(
		{
			...description,
			constraints,
			version: definition.version ?? '1',
			policyVersion: definition.policyVersion ?? '1',
		},
		bounds,
	)
	let described: Promise<TableMutationMetadata> | undefined
	const describe = () =>
		(described ??= digest(semantic).then((fingerprint) =>
			Object.freeze({ ...description, fingerprint }),
		))
	// oxlint-disable-next-line anti-slop/no-known-value-widening -- Operation-dependent native id argument is added below.
	const args: Record<string, KType> = {
		...fields,
		_sync: k.object({
			key: k.string(),
			issuedAt: k.number(),
			clientKey: k.string().optional(),
			fingerprint: k.string().optional(),
		}),
	}
	if (operation !== 'insert') args[idArg] = k.id(table)
	const endpoint = kCustomMutation(
		mutationGeneric,
		NoOp,
	)({
		args,
		returns: v.union(v.id(table), v.null()),
		handler: async (host, input) => {
			// SAFETY: the owned native argument definition validates this replay envelope.
			const { _sync, ...valuesInput } = input as Replay & Record<string, Value>
			const fingerprint = (await describe()).fingerprint
			if (_sync.fingerprint !== fingerprint)
				fail('definition', 'Mutation definition fingerprint mismatch')
			// SAFETY: native registration limits input to Convex values.
			const raw = valuesInput as Record<string, Value>
			const writeFields = Object.fromEntries(
				Object.keys(fields)
					.filter((name) => Object.hasOwn(raw, name))
					.map((name) => [name, raw[name]]),
			)
			// SAFETY: registration validates exactly these native field arguments.
			const declared = Object.freeze(writeFields) as Readonly<KArgsInput<F>>
			// SAFETY: this native mutation has the schema supplied by the constructor's trusted app definition.
			const ctx = await definition.context(
				host as GenericMutationCtx<DataModelFromSchemaDefinition<S>>,
				Object.freeze(structuredClone(raw)) as Readonly<Omit<MutationArgs<F, O, N, I>, '_sync'>>,
			)
			if (!ctx.scope) throw new Error('tableMutation requires a trusted viewer/tenant scope')
			await definition.before?.(structuredClone(declared))
			const now = Date.now()
			if (
				!_sync.key.startsWith(`${_sync.issuedAt}:`) ||
				!_sync.key ||
				_sync.key.length > 256 ||
				!Number.isSafeInteger(_sync.issuedAt) ||
				_sync.issuedAt > now + 30_000 ||
				now - _sync.issuedAt >= lifetimeMs
			)
				fail('expired', 'Write replay lifetime expired or invalid')
			const canonical = canonicalConvexBytes(
				{ ...raw, issuedAt: _sync.issuedAt, clientKey: _sync.clientKey ?? null },
				bounds,
			)
			// Receipts use the native host writer, never an RLS-filtered receipt query, in this same OCC transaction.
			const receipts = await host.db
				.query(definition.receipts)
				.withIndex('by_scope_key', (q) => {
					// SAFETY: syncReceipts defines this exact composite index.
					const index = q as IndexRangeBuilder<GenericDocument, ['scope', 'key']>
					return index.eq('scope', ctx.scope).eq('key', _sync.key)
				})
				.collect()
			if (receipts.length > 1) fail('conflict', 'Ambiguous write receipt')
			const receipt = receipts[0]
			if (receipt) {
				if (receipt.input !== canonical || receipt.operation !== fingerprint)
					fail('conflict', 'Replay key already used with different input')
				if (receipt.expiresAt <= now) fail('expired', 'Write receipt expired')
				return receipt.result
			}
			// SAFETY: all dynamic table/id/field dispatch below is constrained by this registry definition and native validators.
			const db = ctx.db
			const values = tableWriteValues(writeFields, constraints)
			for (const [name, fill] of Object.entries(server)) values[name] = fill(ctx.scope)
			let result: GenericId<string> | null = null
			if (operation === 'insert') {
				// SAFETY: the registry and native schema constrain these stored fields.
				result = await db.insert(table, values as never)
			} else {
				// SAFETY: native registration validated this id against the declared table.
				const id = raw[idArg] as GenericId<string>
				// SAFETY: native k.id(table) validated the target id.
				const row = await db.get(id as never)
				if (
					!row ||
					Object.entries(constraints).some(
						([name, value]) =>
							canonicalConvexBytes(row[name], bounds) !== canonicalConvexBytes(value, bounds),
					)
				)
					fail('refused', 'Access refused')
				if (operation === 'patch') {
					// SAFETY: native id and declared storage field validators constrain this patch.
					await db.patch(id as never, values as never)
				} else {
					// SAFETY: native k.id(table) validated the target id.
					await db.delete(id as never)
				}
			}
			await host.db.insert(definition.receipts, {
				scope: ctx.scope,
				key: _sync.key,
				operation: fingerprint,
				input: canonical,
				result,
				expiresAt: _sync.issuedAt + lifetimeMs,
			})
			return result
		},
	})
	definitions.set(endpoint, describe)
	// SAFETY: native registration implements exactly the declared fields, table id and replay token above.
	return endpoint as RegisteredMutation<
		'public',
		MutationArgs<F, O, N, I>,
		Promise<O extends 'insert' ? GenericId<N> : null>
	>
}
const bounds = {
	maxDepth: 16,
	maxNodes: 4096,
	maxBytes: 1_000_000,
	maxArrayLength: 1024,
	maxObjectFields: 256,
}
function json(validator: GenericValidator): ValidatorJSON {
	// SAFETY: native validators expose JSON at registration; public union omits the accessor.
	return (validator as GenericValidator & { json: ValidatorJSON }).json
}
function fail(code: string, message: string): never {
	throw new ConvexError({ code: `SYNC_WRITE_${code.toUpperCase()}`, message })
}
