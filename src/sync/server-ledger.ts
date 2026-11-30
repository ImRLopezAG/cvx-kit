import type { DataModelFromSchemaDefinition, SchemaDefinition, GenericDatabaseWriter, IndexRangeBuilder } from 'convex/server'
import { ConvexError } from 'convex/values'
import type { KArgField } from '../registration'
import type { Value } from 'convex/values'
import type { syncEngineTable, SyncEngineContext, SyncEngineEnvelope, SyncEngineScope } from './server'

export const SYNC_ENGINE_TABLE = 'sync_engine'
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
export type EngineModel = DataModelFromSchemaDefinition<
	SchemaDefinition<{ [SYNC_ENGINE_TABLE]: ReturnType<typeof syncEngineTable> }, true>
>

export function scopeKeys(fields: Readonly<Record<string, KArgField | Value>>) {
	const keys = Object.keys(fields).sort()
	for (const key of keys)
		if (reserved.has(key)) throw new Error(`sync_engine reserves field ${key}`)
	return keys
}

export async function prepare(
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
