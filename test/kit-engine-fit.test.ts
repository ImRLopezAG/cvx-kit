import { applySyncEngineEffect } from '../src/effect'
// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { defineSchema, mutationGeneric, makeFunctionReference } from 'convex/server'
import { v } from 'convex/values'
import { Context, Effect } from 'effect'
import { defineErrorContract } from '../src/modules/contracts/errors'
import { k } from '../src/k'
import { effectApiBuilder } from '../src/modules/effect/api'
import { syncEngineMutation, syncEngineTable } from '../src/sync/server'

class Amount extends Context.Service<Amount, { value: number }>()('Amount') {}
const normal = syncEngineMutation(mutationGeneric)({
	args: k.strictObject({ value: k.number() }),
	returns: k.number(),
	handler: (_ctx, args) => args.value,
})
const native = syncEngineMutation(mutationGeneric)({
	args: v.object({ value: v.number() }),
	returns: v.number(),
	handler: (_ctx, args) => args.value,
})
const effect = syncEngineMutation(
	effectApiBuilder(mutationGeneric, {
		services: () => Context.make(Amount, { value: 7 }),
		errors: defineErrorContract({ DENIED: { message: 'Denied', details: {} } }),
	}),
)({
	args: k.strictObject({ value: k.number() }),
	returns: k.number(),
	handler: (_ctx, args) => Effect.map(Amount, (amount) => amount.value + args.value),
})
const bridge = effectApiBuilder(mutationGeneric, {
	services: () => Context.make(Amount, { value: 9 }),
})({
	args: { _sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })) },
	returns: k.number(),
	handler: (ctx, args) =>
		applySyncEngineEffect(
			ctx,
			args._sync,
			Effect.map(Amount, (amount) => amount.value),
		),
})
const schema = defineSchema({ sync_engine: syncEngineTable() })
const modules = {
	'./_generated/api.ts': async () => ({}),
	'./fit.ts': async () => ({ normal, native, effect, bridge }),
}
for (const name of ['normal', 'native', 'effect'])
	test(`ledger accepts ${name} args and retains declared result`, async () => {
		const db = convexTest(schema, modules).withIdentity({ subject: 'alice' })
		const ref = makeFunctionReference<
			'mutation',
			{ value: number; _sync?: { clientId: string; seq: number } },
			number
		>(`fit:${name}`)
		const args = { value: 2, _sync: { clientId: name, seq: 1 } }
		expect(await db.mutation(ref, args)).toBe(name === 'effect' ? 9 : 2)
		await expect(db.mutation(ref, args)).rejects.toThrow('already-applied')
	})
test('Effect bridge preserves provided services and duplicate skips command', async () => {
	const db = convexTest(schema, modules).withIdentity({ subject: 'alice' })
	const ref = makeFunctionReference<
		'mutation',
		{ _sync?: { clientId: string; seq: number } },
		number
	>('fit:bridge')
	expect(await db.mutation(ref, { _sync: { clientId: 'bridge', seq: 1 } })).toBe(9)
	await expect(db.mutation(ref, { _sync: { clientId: 'bridge', seq: 1 } })).rejects.toThrow(
		'already-applied',
	)
})

import { syncEngineKTable, syncEngineRules } from '../src/sync/server'
import { defineRelations } from '../src/relations'
import { createQueryEngine } from '../src/querying'
import { composeRules, createTenantRules, wrapDatabaseWriter } from '../src/tenancy'
import type { DataModelFromSchemaDefinition } from 'convex/server'
import { kCustomMutation } from '../src/registration'

const boundary = syncEngineKTable({ fields: { tenant: k.string(), organizationId: k.string() } })
const relations = defineRelations({ sync_engine: boundary }, () => ({}))
const scopedSchema = defineSchema({ sync_engine: boundary.table })
type ScopedDM = DataModelFromSchemaDefinition<typeof scopedSchema>
const secured = kCustomMutation(mutationGeneric, {
	args: {},
	input: async (ctx) => {
		const identity = (await ctx.auth.getUserIdentity())!
		const subject = identity.subject
		const scope = { tenant: 'one', organizationId: String(identity.organizationId ?? 'org') }
		const db = wrapDatabaseWriter(
			ctx,
			ctx.db,
			composeRules<unknown, ScopedDM>(
				createTenantRules('one', ['sync_engine']),
				syncEngineRules(subject, scope),
			),
			{ defaultPolicy: 'deny' },
		)
		return { ctx: { db, ...scope }, args: {} }
	},
})
const scoped = syncEngineMutation(secured, {
	scope: (ctx) => ({ tenant: ctx.tenant, organizationId: ctx.organizationId }),
})({
	args: k.strictObject({ value: k.number() }),
	returns: k.number(),
	handler: (_ctx, args) => args.value,
})
test('kTable ledger fits relations, query engine and deny-default tenant writer with supplied policy', async () => {
	expect(() =>
		createQueryEngine({
			schema: scopedSchema,
			relations,
			cursor: { version: 'v1', currentKeyId: 'test', keys: { test: new Uint8Array(64).fill(7) } },
		}),
	).not.toThrow()
	const db = convexTest(scopedSchema, {
		'./_generated/api.ts': async () => ({}),
		'./fit.ts': async () => ({ scoped }),
	})
	const ref = makeFunctionReference<
		'mutation',
		{ value: number; _sync?: { clientId: string; seq: number } },
		number
	>('fit:scoped')
	expect(
		await db
			.withIdentity({ subject: 'alice' })
			.mutation(ref, { value: 3, _sync: { clientId: 'same', seq: 1 } }),
	).toBe(3)
	expect(
		await db
			.withIdentity({ subject: 'bob' })
			.mutation(ref, { value: 4, _sync: { clientId: 'same', seq: 1 } }),
	).toBe(4)
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows.map((row) => [row.subject, row.tenant, row.organizationId])).toEqual([
		['alice', 'one', 'org'],
		['bob', 'one', 'org'],
	])
})

test('trusted extra scope columns participate in duplicate lookup', async () => {
	const db = convexTest(scopedSchema, {
		'./_generated/api.ts': async () => ({}),
		'./fit.ts': async () => ({ scoped }),
	})
	const ref = makeFunctionReference<
		'mutation',
		{ value: number; _sync?: { clientId: string; seq: number } },
		number
	>('fit:scoped')
	for (const organizationId of ['orgA', 'orgB'])
		expect(
			await db
				.withIdentity({ subject: 'alice', organizationId })
				.mutation(ref, { value: 1, _sync: { clientId: 'same-device', seq: 1 } }),
		).toBe(1)
	expect(
		(await db.run((ctx) => ctx.db.query('sync_engine').collect())).map((row) => row.organizationId),
	).toEqual(['orgA', 'orgB'])
})

const typedRefusal = { code: 'EXPECTED' } as const
let projectedFailure: unknown
const failedBridge = effectApiBuilder(mutationGeneric, {
	services: () => Context.make(Amount, { value: 9 }),
	mapError: (error) => {
		projectedFailure = error
		return new Error('typed command refusal')
	},
})({
	args: { _sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })) },
	returns: k.number(),
	handler: (ctx, args) =>
		applySyncEngineEffect(
			ctx,
			args._sync,
			Effect.gen(function* () {
				yield* Amount
				yield* Effect.promise(() =>
					ctx.db.insert('sync_engine', {
						subject: 'command-write',
						clientId: 'business',
						lastSeq: 1,
						updatedAt: 0,
					}),
				)
				return yield* Effect.fail(typedRefusal)
			}),
		),
})
test('typed Effect failure preserves its error and rolls back both command and ledger', async () => {
	const db = convexTest(schema, { ...modules, './failure.ts': async () => ({ failedBridge }) })
	const ref = makeFunctionReference<
		'mutation',
		{ _sync: { clientId: string; seq: number } },
		number
	>('failure:failedBridge')
	await expect(
		db.withIdentity({ subject: 'alice' }).mutation(ref, { _sync: { clientId: 'failure', seq: 1 } }),
	).rejects.toThrow('typed command refusal')
	expect(projectedFailure).toBe(typedRefusal)
	expect(await db.run((ctx) => ctx.db.query('sync_engine').collect())).toEqual([])
})

// The trusted client partition is not an authenticated-owner claim in the wire envelope.
const hostScopeProbe = syncEngineMutation(secured, {
	scope: (ctx) => ({ tenant: ctx.tenant, organizationId: ctx.organizationId }),
})({
	args: k.strictObject({ value: k.string() }),
	returns: k.string(),
	handler: async (ctx, args) => `${(await ctx.auth.getUserIdentity())!.subject}:${args.value}`,
})
test('ledger own-row policy applies an A-associated envelope as the current authenticated B viewer', async () => {
	const db = convexTest(scopedSchema, {
		'./_generated/api.ts': async () => ({}),
		'./fit.ts': async () => ({ hostScopeProbe }),
	})
	const ref = makeFunctionReference<
		'mutation',
		{ value: string; _sync: { clientId: string; seq: number } },
		string
	>('fit:hostScopeProbe')
	const result = await db.withIdentity({ subject: 'B' }).mutation(ref, {
		value: 'A-queued-command',
		_sync: { clientId: 'A-device-outbox', seq: 1 },
	})
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(result).toBe('B:A-queued-command')
	expect(rows.map((row) => row.subject)).toEqual(['B'])
	console.log(
		JSON.stringify({
			probe: 'wrong-initial-host-scope',
			result,
			ledgerSubjects: rows.map((row) => row.subject),
		}),
	)
})
