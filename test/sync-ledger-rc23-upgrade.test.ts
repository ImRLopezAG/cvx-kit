// @vitest-environment node
// The rc.23 → rc.24 ledger upgrade described in skills/cvx-kit/references/sync.md.
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	defineTable,
	internalMutationGeneric,
	makeFunctionReference,
	mutationGeneric,
	type TableDefinition,
} from 'convex/server'
import { v, type Value } from 'convex/values'
import { k } from '../src/k'
import { kTable, tenantTable } from '../src/table'
import { defineRelations } from '../src/relations'
import { applySyncEngine, syncEngineKTable, syncEngineTable } from '../src/sync/server'

const TENANT = { tenant: 'one' }
const syncArgs = {
	value: v.any(),
	_sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })),
}
const write = mutationGeneric({
	args: syncArgs,
	handler: (ctx, input) =>
		applySyncEngine(ctx, input._sync, async () => input.value, { args: input }),
})
const other = mutationGeneric({
	args: syncArgs,
	handler: (ctx, input) =>
		applySyncEngine(ctx, input._sync, async () => input.value, { args: input }),
})
const tenantWrite = mutationGeneric({
	args: syncArgs,
	handler: (ctx, input) =>
		applySyncEngine(ctx, input._sync, async () => input.value, {
			args: input,
			scope: TENANT,
			scopeFirst: true,
		}),
})
// The cleanup mutation from the sync guide, with the guide's page size of 50 lowered to 2.
const clearRef = makeFunctionReference<
	'mutation',
	{ cursor: string | null; cleaned?: number },
	{ done: boolean; cleaned: number }
>('upgrade:clearRc23Results')
const clearRc23Results = internalMutationGeneric({
	args: { cursor: v.union(v.string(), v.null()), cleaned: v.optional(v.number()) },
	handler: async (ctx, { cursor, cleaned = 0 }): Promise<{ done: boolean; cleaned: number }> => {
		const page = await ctx.db.query('sync_engine').paginate({ cursor, numItems: 2 })
		for (const row of page.page)
			if (row.results?.some((entry: { seq: number }) => 'result' in entry)) {
				await ctx.db.patch(row._id, {
					results: row.results.map((entry: { seq: number }) =>
						'result' in entry ? { seq: entry.seq } : entry,
					),
				})
				cleaned++
			}
		if (page.isDone) console.log(`clearRc23Results done: ${cleaned} rows cleaned`)
		else
			await ctx.scheduler.runAfter(0, clearRef, { cursor: page.continueCursor, cleaned })
		return { done: page.isDone, cleaned }
	},
})
const modules = {
	'./_generated/api.ts': async () => ({}),
	'./ledger.ts': async () => ({ write, other, tenantWrite }),
	'./upgrade.ts': async () => ({ clearRc23Results }),
}
const ref = (name: string) => makeFunctionReference<'mutation', any, any>(`ledger:${name}`)

/** One-office's rc.23 hand declaration with the documented `resultJson` line added. */
function handDeclared() {
	const ledger = tenantTable('sync_engine', {
		subject: k.string(),
		clientId: k.string(),
		lastSeq: k.number(),
		results: k
			.array(
				k.object({
					seq: k.number(),
					result: k.any().optional(),
					resultJson: k.string().optional(),
					functionName: k.string().optional(),
					argsHash: k.string().optional(),
					appliedAt: k.number().optional(),
				}),
			)
			.optional(),
	})
	ledger.table
		.index('by_subject_and_clientId', ['tenant', 'subject', 'clientId'])
		.index('by_updatedAt', ['tenant', 'updatedAt'])
	return ledger
}
const declarations = {
	'syncEngineTable({ rc23Results: true })': () => ({
		table: syncEngineTable({ rc23Results: true }),
		fn: 'write',
	}),
	'syncEngineKTable({ rc23Results: true })': () => ({
		table: syncEngineKTable({ rc23Results: true }).table,
		fn: 'write',
	}),
	'hand-declared tenantTable with result and resultJson': () => ({
		table: handDeclared().table,
		fn: 'tenantWrite',
	}),
}
function backend(table: TableDefinition) {
	// Schema validation is on: every stored row must match the declaration, as at schema push.
	const db = convexTest(
		defineSchema({ sync_engine: table, notes: defineTable({ text: v.string() }) }),
		modules,
	)
	return { db, alice: db.withIdentity({ subject: 'alice', ...TENANT }) }
}
/** rc.23 rows: a bound, fresh `result` payload that rc.23 would have replayed. */
function rc23Row(clientId: string) {
	return {
		subject: 'alice',
		clientId,
		lastSeq: 1,
		updatedAt: Date.now(),
		results: [
			{
				seq: 1,
				result: 'rc.23 private',
				functionName: JSON.stringify(['', 'ledger:write']),
				argsHash: '0'.repeat(64),
				appliedAt: Date.now(),
			},
		],
	}
}
async function acknowledgement(promise: Promise<unknown>) {
	try {
		await promise
	} catch (error) {
		expect(error).toHaveProperty('data._sync', 'already-applied')
		// SAFETY: the assertion above checked the Convex protocol error data.
		return (error as { data: Record<string, Value> }).data
	}
	throw new Error('expected already-applied')
}
afterEach(() => {
	vi.useRealTimers()
})

for (const [name, declare] of Object.entries(declarations))
	test(`${name}: rc.23 rows pass validation, replay nothing and are rewritten on the next write`, async () => {
		const { table, fn } = declare()
		const { db, alice } = backend(table)
		const replay = { value: 'rc.23 private', _sync: { clientId: 'device', seq: 1 } }
		await alice.mutation(ref(fn), replay)
		// Rewrite the entry in rc.23's shape, keeping its real function and argument binding.
		await db.run(async (ctx) => {
			const [row] = await ctx.db.query('sync_engine').collect()
			const { resultJson, ...binding } = row!.results![0]!
			await ctx.db.patch(row!._id, {
				results: [{ ...binding, result: JSON.parse(resultJson!) }],
			})
		})
		expect(await acknowledgement(alice.mutation(ref(fn), replay))).not.toHaveProperty('result')
		expect(
			await alice.mutation(ref(fn), { value: 'new', _sync: { clientId: 'device', seq: 2 } }),
		).toBe('new')
		const [row] = await db.run((ctx) => ctx.db.query('sync_engine').collect())
		expect(row!.lastSeq).toBe(2)
		expect(row!.results![0]).toEqual({ seq: 1 })
		expect(row!.results![1]).toMatchObject({ seq: 2, resultJson: '"new"' })
		// A new entry replays only to the same subject, client, scope, function and arguments.
		const again = { value: 'new', _sync: { clientId: 'device', seq: 2 } }
		expect(await acknowledgement(alice.mutation(ref(fn), again))).toHaveProperty('result', 'new')
		expect(
			await acknowledgement(alice.mutation(ref(fn), { ...again, value: 'other args' })),
		).not.toHaveProperty('result')
		if (fn === 'write')
			expect(await acknowledgement(alice.mutation(ref('other'), again))).not.toHaveProperty(
				'result',
			)
		// Another subject has its own row and runs the write.
		expect(await db.withIdentity({ subject: 'bob', ...TENANT }).mutation(ref(fn), again)).toBe(
			'new',
		)
	})

test('the final declarations reject an rc.23 row; both rc23Results forms accept it', async () => {
	for (const table of [syncEngineTable(), syncEngineKTable().table])
		await expect(
			backend(table).db.run((ctx) =>
				// SAFETY: the rc.23 entry shape is the invalid input this test submits.
				ctx.db.insert('sync_engine', rc23Row('device') as never),
			),
		).rejects.toThrow(/result/)
	for (const table of [
		syncEngineTable({ rc23Results: true }),
		syncEngineKTable({ rc23Results: true }).table,
	])
		await backend(table).db.run((ctx) => ctx.db.insert('sync_engine', rc23Row('device')))
})

test('the k and plain declarations match entry for entry, with and without rc23Results', () => {
	expect(syncEngineKTable({ rc23Results: true }).table.validator.fields.results).toEqual(
		syncEngineTable({ rc23Results: true }).validator.fields.results,
	)
	expect(syncEngineKTable().table.validator.fields.results).toEqual(
		syncEngineTable().validator.fields.results,
	)
	expect(JSON.stringify(syncEngineKTable().table.validator)).not.toContain('"any"')
	expect(JSON.stringify(syncEngineTable().validator)).not.toContain('"any"')
})

test('a registry that owns the transitional ledger while rc.23 rows exist keeps working, then owns it fully after cleanup', async () => {
	vi.useFakeTimers()
	const notes = kTable('notes', { text: k.string() })
	const transitional = syncEngineKTable({ rc23Results: true })
	const relations = defineRelations({ notes, sync_engine: transitional }, () => ({}))
	const { db, alice } = backend(transitional.table)
	for (const clientId of ['a', 'b', 'c', 'd', 'e'])
		await db.run((ctx) => ctx.db.insert('sync_engine', rc23Row(clientId)))
	// As on rc.23: the registry builds, but cannot compute an identity while `any` is declared.
	expect(() => relations.identity).toThrow('Unsupported native validation form')
	// The ledger runtime still works and never replays an rc.23 result.
	const replay = { value: 'rc.23 private', _sync: { clientId: 'a', seq: 1 } }
	expect(await acknowledgement(alice.mutation(ref('write'), replay))).not.toHaveProperty('result')
	await alice.mutation(ref('write'), { value: 'kept', _sync: { clientId: 'b', seq: 2 } })

	const log = vi.spyOn(console, 'log').mockImplementation(() => {})
	// Row b was already rewritten by its own write, so the first page (a, b) cleans one row.
	expect(await db.mutation(clearRef, { cursor: null })).toEqual({ done: false, cleaned: 1 })
	await db.finishAllScheduledFunctions(vi.runAllTimers)
	// Completion is visible: the last page logs `done` with the count of rewritten rows.
	expect(log).toHaveBeenCalledWith('clearRc23Results done: 4 rows cleaned')
	log.mockRestore()
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows.map((row) => [row.clientId, row.lastSeq, row.results])).toEqual([
		['a', 1, [{ seq: 1 }]],
		['b', 2, [{ seq: 1 }, expect.objectContaining({ seq: 2, resultJson: '"kept"' })]],
		['c', 1, [{ seq: 1 }]],
		['d', 1, [{ seq: 1 }]],
		['e', 1, [{ seq: 1 }]],
	])

	// The final declaration accepts every cleaned row, and the registry now has an identity.
	const ledger = syncEngineKTable()
	const final = backend(ledger.table)
	for (const { _id, _creationTime, ...row } of rows)
		await final.db.run((ctx) => ctx.db.insert('sync_engine', row))
	expect(defineRelations({ notes, sync_engine: ledger }, () => ({})).identity).toEqual(
		expect.any(String),
	)
	// High-water marks survived: an already-applied write is still not applied again.
	await acknowledgement(
		final.alice.mutation(ref('write'), { value: 'x', _sync: { clientId: 'c', seq: 1 } }),
	)
})
