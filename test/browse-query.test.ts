// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	makeFunctionReference,
	type GenericQueryCtx,
	type DataModelFromSchemaDefinition,
} from 'convex/server'
import { v } from 'convex/values'
import { k } from '../src/k'
import { kTable } from '../src/table'
import { defineRelations } from '../src/relations'
import { defineFilterContract } from '../src/filters'
import { browseQuery } from '../src/querying'
import { registerQueryReader } from '../src/querying/security'

const items = kTable(
	'items',
	{ name: k.string(), score: k.number(), owner: k.string() },
	{ publicFields: ['name', 'score'] },
)
const schema = defineSchema({ items: items.table.index('by_score', ['score']) })
const relations = defineRelations({ items }, () => ({}))
const contract = defineFilterContract({ name: v.string(), score: v.number(), owner: v.string() })
const seen: object[] = []
const definition = {
	schema,
	relations,
	table: 'items' as const,
	contract,
	index: 'by_score',
	order: 'asc' as const,
	args: { tenant: v.string() },
	constraints: { score: { gte: 0 } },
	cursor: { version: '1', currentKeyId: 't', keys: { t: new Uint8Array(64).fill(9) } },
	context: (
		ctx: GenericQueryCtx<DataModelFromSchemaDefinition<typeof schema>>,
		args: { tenant: string },
	) => {
		seen.push(args)
		return {
			db: registerQueryReader(ctx.db, ctx.db, {
				scope: {
					mode: 'trusted',
					principal: args.tenant,
					organization: null,
					tenant: null,
					role: null,
				},
				rules: {},
				defaultPolicy: 'allow',
			}),
		}
	},
}

test('browseQuery owns fixed scalar filtering, ordering, projection and bounded continuation', async () => {
	const endpoint = browseQuery(definition)
	const t = convexTest(schema, {
		'./items.ts': async () => ({ endpoint }),
		'./_generated/server.ts': async () => ({}),
	})
	await t.run(async (ctx) => {
		for (const score of [-1, 1, 2, 3])
			await ctx.db.insert('items', { name: `item${score}`, score, owner: 'secret' })
	})
	const ref = makeFunctionReference<'query'>('items:endpoint')
	const first = await t.query(ref, {
		tenant: 'A',
		filters: { score: { gte: 1 } },
		paginationOpts: { numItems: 1, cursor: null },
	})
	expect(first.page).toMatchObject([{ name: 'item1', score: 1 }])
	expect(first.page[0]).not.toHaveProperty('owner')
	const second = await t.query(ref, {
		tenant: 'A',
		filters: { score: { gte: 1 } },
		paginationOpts: { numItems: 1, cursor: first.continueCursor },
	})
	expect(second.page).toMatchObject([{ score: 2 }])
	const bounded = await t.query(ref, {
		tenant: 'A',
		filters: { score: { gte: 1 } },
		paginationOpts: { numItems: 10, cursor: null, endCursor: first.continueCursor },
	})
	expect(bounded.page).toHaveLength(1)
	expect(seen.every((args) => JSON.stringify(args) === '{"tenant":"A"}')).toBe(true)
})

test('browse metadata changes with fixed semantics but never callback identity', async () => {
	const { browseQueryMetadata } = await import('../src/querying')
	const a = await browseQueryMetadata(browseQuery(definition))
	const b = await browseQueryMetadata(
		browseQuery({ ...definition, context: (ctx, args) => definition.context(ctx, args) }),
	)
	expect(a?.fingerprint).toBe(b?.fingerprint)
	expect(
		(
			await browseQueryMetadata(
				browseQuery({
					...definition,
					contract: defineFilterContract({
						owner: v.string(),
						score: v.number(),
						name: v.string(),
					}),
				}),
			)
		)?.fingerprint,
	).toBe(a?.fingerprint)
	for (const change of [
		{ version: '2' },
		{ policyVersion: '2' },
		{ order: 'desc' as const },
		{ constraints: { score: { gt: 0 } } },
		{ args: { tenant: v.string(), extra: v.optional(v.boolean()) } },
		{ contract: defineFilterContract({ score: v.number() }) },
	]) {
		expect(
			(await browseQueryMetadata(browseQuery({ ...definition, ...change })))?.fingerprint,
		).not.toBe(a?.fingerprint)
	}
	const { kCustomQuery } = await import('../src/registration')
	const { queryGeneric } = await import('convex/server')
	const { NoOp } = await import('convex-helpers/server/customFunctions')
	const arbitrary = kCustomQuery(
		queryGeneric,
		NoOp,
	)({ args: relations.tables.items.filters(contract), handler: (_ctx, args) => args.filters ?? {} })
	expect(browseQueryMetadata(arbitrary)).toBeUndefined()
})

test('browseQuery rejects custom execution, search, relations and nested public projections at definition time', () => {
	for (const key of ['handler', 'map', 'middleware', 'search', 'relationsSelection', 'topN']) {
		expect(() => browseQuery({ ...definition, [key]: () => ({}) })).toThrow('does not support')
	}
	expect(() => browseQuery({ ...definition, index: 'search_name' })).toThrow('native search')
	const nested = kTable('nested', { data: k.array(k.string()) }, { publicFields: ['data'] })
	const nestedSchema = defineSchema({ nested: nested.table.index('by_data', ['data']) })
	const nestedRelations = defineRelations({ nested }, () => ({}))
	expect(() =>
		browseQuery({
			...definition,
			schema: nestedSchema,
			relations: nestedRelations,
			table: 'nested',
			index: 'by_data',
			contract: defineFilterContract({}),
			constraints: {},
			context: (ctx) => ({ db: ctx.db }),
		}),
	).toThrow('scalar public projection')
})

test.each([
	['top-level optionality', v.string(), v.optional(v.string())],
	[
		'nested optionality',
		v.object({ value: v.string() }),
		v.object({ value: v.optional(v.string()) }),
	],
	['number versus int64', v.number(), v.int64()],
	['literal values', v.literal('a'), v.literal('b')],
	['int64 versus numeric literal', v.literal(1n), v.literal(1)],
	['id table', v.id('items'), v.id('other')],
	['bytes domain', v.bytes(), v.string()],
	['union members', v.union(v.string(), v.number()), v.union(v.string(), v.boolean())],
])('residual fingerprint includes %s', async (_name, left, right) => {
	const { browseQueryMetadata } = await import('../src/querying')
	const fingerprint = async (validator: typeof left | typeof right) =>
		(await browseQueryMetadata(
			browseQuery({
				...definition,
				args: { value: validator },
				context: (ctx) => definition.context(ctx, { tenant: 'fixed' }),
			}),
		))!.fingerprint
	expect(await fingerprint(left)).not.toBe(await fingerprint(right))
})

test('browseQuery page size defaults to 100, accepts a bounded override and names maxPageSize in errors', async () => {
	const endpoint = browseQuery({ ...definition, maxPageSize: 250 })
	const normal = browseQuery(definition)
	const t = convexTest(schema, {
		'./items.ts': async () => ({ endpoint, normal }),
		'./_generated/server.ts': async () => ({}),
	})
	await t.run(async (ctx) => {
		for (let score = 0; score < 190; score++)
			await ctx.db.insert('items', { name: `item${score}`, score, owner: 'A' })
	})
	const input = { tenant: 'A', paginationOpts: { numItems: 200, cursor: null } }
	const result = await t.query(makeFunctionReference<'query'>('items:endpoint'), input)
	expect(result.page).toHaveLength(190)
	expect(result.isDone).toBe(true)
	await expect(t.query(makeFunctionReference<'query'>('items:normal'), input)).rejects.toThrow(
		'browseQuery maxPageSize (100)',
	)
	await expect(
		t.query(makeFunctionReference<'query'>('items:endpoint'), {
			...input,
			paginationOpts: { numItems: 251, cursor: null },
		}),
	).rejects.toThrow('browseQuery maxPageSize (250)')
	for (const maxPageSize of [0, 1001, 1.5])
		expect(() => browseQuery({ ...definition, maxPageSize })).toThrow('maxPageSize')
})
