// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { defineSchema, mutationGeneric, makeFunctionReference } from 'convex/server'
import { v } from 'convex/values'
import { k } from '../src/k'
import { defineRelations } from '../src/relations'
import { createQueryEngine } from '../src/querying'
import { tenantTable } from '../src/table'
import { kCustomMutation } from '../src/registration'
import { composeRules, createTenantRules, wrapDatabaseWriter } from '../src/tenancy'
import {
	cleanupSyncEngine,
	applySyncEngine,
	syncEngineKTable,
	syncEngineMutation,
	syncEngineRules,
	syncEngineTable,
} from '../src/sync/server'

for (const form of ['native', 'kit'] as const)
	test(`${form} ledger scope-first indexes put tenant before identity and cleanup time`, () => {
		const table =
			form === 'native'
				? syncEngineTable({
						fields: { organizationId: v.string(), tenant: v.string() },
						scopeFirst: true,
					})
				: syncEngineKTable({
						fields: { organizationId: k.string(), tenant: k.string() },
						scopeFirst: true,
					}).table
		expect(table).toHaveProperty('indexes', [
			{
				indexDescriptor: 'by_subject_and_clientId',
				fields: ['tenant', 'organizationId', 'subject', 'clientId'],
			},
			{ indexDescriptor: 'by_updatedAt', fields: ['tenant', 'organizationId', 'updatedAt'] },
		])
	})

test('default ledger index order stays unchanged', () => {
	const table = syncEngineTable({ fields: { tenant: v.string(), organizationId: v.string() } })
	expect(table).toHaveProperty('indexes', [
		{
			indexDescriptor: 'by_subject_and_clientId',
			fields: ['subject', 'clientId', 'organizationId', 'tenant'],
		},
		{ indexDescriptor: 'by_updatedAt', fields: ['updatedAt'] },
	])
})

const ledger = syncEngineKTable({
	fields: { tenant: k.string(), organizationId: k.string() },
	scopeFirst: true,
})
const relations = defineRelations({ sync_engine: ledger }, () => ({}))
const schema = defineSchema({ sync_engine: ledger.table })
const secured = kCustomMutation(mutationGeneric, {
	args: {},
	input: async (ctx) => {
		const identity = (await ctx.auth.getUserIdentity())!
		const scope = { organizationId: 'org', tenant: String(identity.tenant) }
		const db = wrapDatabaseWriter(
			ctx,
			ctx.db,
			composeRules(
				createTenantRules(scope.tenant, ['sync_engine']),
				syncEngineRules(identity.subject, scope),
			),
			{ defaultPolicy: 'deny' },
		)
		return { ctx: { db, scope }, args: {} }
	},
})
const write = syncEngineMutation(secured, { scopeFirst: true, scope: (ctx) => ctx.scope })({
	args: k.strictObject({ value: k.number() }),
	returns: k.number(),
	handler: (_ctx, args) => args.value,
})
const cleanup = secured({
	args: { limit: v.number() },
	returns: v.number(),
	handler: (ctx, args) =>
		cleanupSyncEngine(ctx, {
			olderThan: 1,
			limit: args.limit,
			scopeFirst: true,
			scope: ctx.scope,
		}),
})
const direct = mutationGeneric({
	args: { _sync: v.object({ clientId: v.string(), seq: v.number() }) },
	handler: (ctx, args) =>
		applySyncEngine(ctx, args._sync, () => 11, {
			scope: { tenant: 'one', organizationId: 'org' },
			scopeFirst: true,
		}),
})
const mismatched = syncEngineMutation(secured, { scope: (ctx) => ctx.scope })({
	args: {},
	handler: () => 'must not run',
})
const ref = makeFunctionReference<
	'mutation',
	{ value: number; _sync: { clientId: string; seq: number } },
	number
>('scoped:write')
function backend() {
	return convexTest(schema, {
		'./_generated/api.ts': async () => ({}),
		'./scoped.ts': async () => ({ write, cleanup, direct, mismatched }),
	})
}

test('tenant-first kit ledger works under deny-default rules and isolates identical devices across tenants', async () => {
	expect(() =>
		createQueryEngine({
			schema,
			relations,
			cursor: {
				version: 'v1',
				currentKeyId: 'test',
				keys: { test: new Uint8Array(64).fill(7) },
			},
		}),
	).not.toThrow()
	const db = backend()
	for (const tenant of ['one', 'two']) {
		const viewer = db.withIdentity({ subject: 'alice', tenant })
		const args = { value: 7, _sync: { clientId: 'device', seq: 1 } }
		expect(await viewer.mutation(ref, args)).toBe(7)
		await expect(viewer.mutation(ref, args)).rejects.toThrow('already-applied')
	}
	expect(
		(await db.run((ctx) => ctx.db.query('sync_engine').collect())).map((row) => row.tenant),
	).toEqual(['one', 'two'])
})

test('scope-first cleanup reads only the trusted tenant range and respects its limit', async () => {
	const db = backend()
	await db.run(async (ctx) => {
		for (const [i, tenant] of ['one', 'one', 'two'].entries())
			await ctx.db.insert('sync_engine', {
				tenant,
				organizationId: 'org',
				subject: 'alice',
				clientId: String(i),
				lastSeq: 1,
				updatedAt: 0,
			})
	})
	const viewer = db.withIdentity({ subject: 'alice', tenant: 'one' })
	const cleanupRef = makeFunctionReference<'mutation', { limit: number }, number>('scoped:cleanup')
	expect(await viewer.mutation(cleanupRef, { limit: 1 })).toBe(1)
	expect(
		(await db.run((ctx) => ctx.db.query('sync_engine').collect())).map((row) => row.tenant),
	).toEqual(['one', 'two'])
	expect(await viewer.mutation(cleanupRef, { limit: 100 })).toBe(1)
	expect(
		(await db.run((ctx) => ctx.db.query('sync_engine').collect())).map((row) => row.tenant),
	).toEqual(['two'])
})

test('direct helper uses the same scope-first lookup order', async () => {
	const db = backend().withIdentity({ subject: 'alice' })
	const directRef = makeFunctionReference<
		'mutation',
		{ _sync: { clientId: string; seq: number } },
		number
	>('scoped:direct')
	const args = { _sync: { clientId: 'direct', seq: 1 } }
	expect(await db.mutation(directRef, args)).toBe(11)
	await expect(db.mutation(directRef, args)).rejects.toThrow('already-applied')
})

test('a runtime order that disagrees with the schema rejects before the handler runs', async () => {
	const db = backend()
	const mismatchRef = makeFunctionReference<
		'mutation',
		{ _sync: { clientId: string; seq: number } },
		string
	>('scoped:mismatched')
	await expect(
		db.withIdentity({ subject: 'alice', tenant: 'one' }).mutation(mismatchRef, {
			_sync: { clientId: 'mismatch', seq: 1 },
		}),
	).rejects.toThrow()
	expect(await db.run((ctx) => ctx.db.query('sync_engine').collect())).toEqual([])
})

test('a host tenantTable declaration can supply the same ledger schema contract', async () => {
	const hostLedger = tenantTable('sync_engine', {
		results: k
			.array(
				k.object({
					seq: k.number(),
					resultJson: k.string().optional(),
					functionName: k.string().optional(),
					argsHash: k.string().optional(),
					appliedAt: k.number().optional(),
				}),
			)
			.optional(),
		organizationId: k.string(),
		subject: k.string(),
		clientId: k.string(),
		lastSeq: k.number(),
	})
	hostLedger.table
		.index('by_subject_and_clientId', ['tenant', 'organizationId', 'subject', 'clientId'])
		.index('by_updatedAt', ['tenant', 'organizationId', 'updatedAt'])
	const hostSchema = defineSchema({ sync_engine: hostLedger.table })
	const hostRelations = defineRelations({ sync_engine: hostLedger }, () => ({}))
	expect(hostRelations.identity).toEqual(expect.any(String))
	expect(() =>
		createQueryEngine({
			schema: hostSchema,
			relations: hostRelations,
			cursor: {
				version: 'v1',
				currentKeyId: 'test',
				keys: { test: new Uint8Array(64).fill(7) },
			},
		}),
	).not.toThrow()
	const db = convexTest(hostSchema, {
		'./_generated/api.ts': async () => ({}),
		'./scoped.ts': async () => ({ write }),
	}).withIdentity({ subject: 'alice', tenant: 'one' })
	const args = { value: 12, _sync: { clientId: 'host-device', seq: 1 } }
	expect(await db.mutation(ref, args)).toBe(12)
	await expect(db.mutation(ref, args)).rejects.toThrow('already-applied')
})
