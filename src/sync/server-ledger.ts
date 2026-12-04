import { SyncError } from './errors'
import { canonicalNative } from '../querying/shared/native-json'
import type {
	DataModelFromSchemaDefinition,
	SchemaDefinition,
	GenericDatabaseWriter,
	IndexRangeBuilder,
} from 'convex/server'
import { ConvexError, convexToJson, jsonToConvex } from 'convex/values'
import type { KArgField } from '../registration'
import type { Value } from 'convex/values'
import type {
	syncEngineTable,
	SyncEngineContext,
	SyncEngineEnvelope,
	SyncEngineScope,
} from './server'

export const SYNC_ENGINE_TABLE = 'sync_engine'
// Per authenticated subject/client/scope row: at most 64 KiB of encoded results.
const RESULT_HISTORY_LENGTH = 8
const RESULT_MAX_BYTES = 8 * 1024
const RESULT_TTL_MS = 60_000
// The retained result is its Convex JSON encoding as a string, so the table declares no `any`.
type ResultEntry = {
	seq: number
	resultJson?: string
	functionName?: string
	argsHash?: string
	appliedAt?: number
}
type RetentionOptions = {
	args?: Readonly<Record<string, Value>>
	canonicalArgs?: string
	retainResults?: boolean
}

type ResultAcknowledgement = SyncEngineEnvelope & { _sync: 'already-applied'; result?: Value }
const reserved = new Set([
	'subject',
	'clientId',
	'lastSeq',
	'results',
	'updatedAt',
	'createdAt',
	'archivedAt',
	'_id',
	'_creationTime',
])
export type EngineModel = DataModelFromSchemaDefinition<
	SchemaDefinition<{ [SYNC_ENGINE_TABLE]: ReturnType<typeof syncEngineTable> }, true>
>

export function scopeKeys(fields: Readonly<Record<string, KArgField | Value>>, scopeFirst = false) {
	const keys = Object.keys(fields).sort()
	for (const key of keys)
		if (reserved.has(key)) throw new SyncError(`sync_engine reserves field ${key}`)
	// Hosts with tenant-first policies need tenant before any additional scope columns.
	return scopeFirst && keys.includes('tenant')
		? ['tenant', ...keys.filter((key) => key !== 'tenant')]
		: keys
}

export async function prepare(
	ctx: SyncEngineContext,
	envelope: SyncEngineEnvelope | undefined,
	scope: SyncEngineScope,
	scopeFirst = false,
	options: RetentionOptions = {},
) {
	if (!envelope) return async () => {}
	if (
		!envelope.clientId ||
		envelope.clientId.length > 128 ||
		!Number.isSafeInteger(envelope.seq) ||
		envelope.seq < 1
	)
		throw new SyncError(
			'sync_engine requires a clientId of 1..128 characters and a positive safe integer seq',
		)
	const keys = scopeKeys(scope, scopeFirst)
	const identity = await ctx.auth.getUserIdentity()
	if (!identity) throw new SyncError('sync_engine requires an authenticated subject')
	// SAFETY: both schema helpers declare the fixed engine indexes; dynamic scope fields are host-owned.
	const db = ctx.db as GenericDatabaseWriter<EngineModel>
	const row = await db
		.query(SYNC_ENGINE_TABLE)
		.withIndex('by_subject_and_clientId', (q) => {
			// SAFETY: runtime and schema options use the same deterministic scope ordering.
			let range = q as IndexRangeBuilder<any, any>
			const identityTerms: [string, Value][] = [
				['subject', identity.subject],
				['clientId', envelope.clientId],
			]
			const scopeTerms: [string, Value][] = keys.map((key) => [key, scope[key]])
			for (const [key, value] of scopeFirst
				? [...scopeTerms, ...identityTerms]
				: [...identityTerms, ...scopeTerms]) {
				// SAFETY: all terms follow the matching declared dynamic index order.
				range = range.eq(key, value) as typeof range
			}
			return range
		})
		.unique()
	const binding = await fingerprint(ctx, options)
	if (row && envelope.seq <= row.lastSeq) {
		const entry = row.results?.find((entry: ResultEntry) => entry.seq === envelope.seq)
		const data: ResultAcknowledgement = {
			_sync: 'already-applied',
			...envelope,
		}
		if (
			entry &&
			binding &&
			fresh(entry, Date.now()) &&
			entry.functionName === binding.functionName &&
			entry.argsHash === binding.argsHash
		) {
			const retained = decodeResult(entry)
			if (retained) data.result = retained.value
		}
		throw new ConvexError(data)
	}
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Builder output is heterogeneous; convexToJson validates the Convex value at this boundary.
	return async (result: unknown) => {
		// Convex returns undefined as null. Round-trip its encoding to snapshot precisely
		// the wire value (including int64, bytes and special floats), never an Effect.
		// SAFETY: convexToJson checks supported runtime values and throws for invalid handler outputs.
		const encoded = convexToJson((result === undefined ? null : result) as Value)
		const resultJson = JSON.stringify(encoded)
		const retained = new TextEncoder().encode(resultJson).byteLength <= RESULT_MAX_BYTES
		const entry: ResultEntry = { seq: envelope.seq }
		const now = Date.now()
		if (retained && binding) Object.assign(entry, binding, { appliedAt: now, resultJson })
		// Oversized results consume a slot too, keeping retention tied to applied writes.
		// Kept entries are rebuilt field by field, which drops an rc.23 `result` payload.
		const results = [
			...(row?.results ?? []).map((old: ResultEntry) => kept(old, now)),
			entry,
		].slice(-RESULT_HISTORY_LENGTH)
		const fields = { lastSeq: envelope.seq, updatedAt: Date.now(), results }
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

async function fingerprint(ctx: SyncEngineContext, options: RetentionOptions) {
	if (
		options.retainResults === false ||
		(options.canonicalArgs === undefined && options.args === undefined) ||
		!ctx.meta
	)
		return
	let metadata
	try {
		metadata = await ctx.meta.getFunctionMetadata()
	} catch (error) {
		// Older Convex hosts do not implement this syscall. Other failures must abort.
		if (
			error instanceof Error &&
			/^Unknown async operation ["']?1\.0\/getFunctionMetadata["']?$/.test(error.message)
		)
			return
		throw error
	}
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Older host metadata is a runtime boundary; incomplete metadata must never enable retention.
	if (typeof metadata?.name !== 'string' || typeof metadata?.componentPath !== 'string') return
	const { _sync: _envelope, ...args } = options.args ?? {}
	// SAFETY: trusted host arguments are Convex values; the encoder validates them.
	const canonical = options.canonicalArgs ?? canonicalNative(convexToJson(args as Value))
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
	return {
		functionName: JSON.stringify([metadata.componentPath, metadata.name]),
		argsHash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
			'',
		),
	}
}

function kept(entry: ResultEntry, now: number): ResultEntry {
	if (!fresh(entry, now) || entry.resultJson === undefined) return { seq: entry.seq }
	const { seq, resultJson, functionName, argsHash, appliedAt } = entry
	return { seq, resultJson, functionName, argsHash, appliedAt }
}

function decodeResult(entry: ResultEntry): { value: Value } | undefined {
	// rc.23 rows stored `result` instead; they carry no resultJson and replay no result.
	if (entry.resultJson === undefined) return
	try {
		return { value: jsonToConvex(JSON.parse(entry.resultJson)) }
	} catch {
		return
	}
}

function fresh(entry: ResultEntry, now: number) {
	return (
		entry.functionName !== undefined &&
		entry.argsHash !== undefined &&
		entry.appliedAt !== undefined &&
		Number.isFinite(entry.appliedAt) &&
		entry.appliedAt <= now &&
		now - entry.appliedAt < RESULT_TTL_MS
	)
}
