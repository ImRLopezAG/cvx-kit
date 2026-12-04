import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { defineSchema, makeFunctionReference } from 'convex/server'
import { v } from 'convex/values'
import { k } from '../src/k'
import { kTable } from '../src/table'
import { defineRelations } from '../src/relations'
import { createQueryEngine } from '../src/querying'
import { queryGeneric, paginationOptsValidator } from 'convex/server'
import { defineFilterContract, type SharedFilters } from '../src/filters'
import { registerQueryReader } from '../src/querying/security'
const fields = {
	text: v.string(),
	amount: v.union(v.int64(), v.number()),
	maybe: v.optional(v.union(v.string(), v.null())),
	flag: v.boolean(),
}
const contract = defineFilterContract(fields)
const items = kTable(
	'items',
	{
		text: k.string(),
		amount: k.union([k.int64(), k.number()]),
		maybe: k.union([k.string(), k.null()]).optional(),
		flag: k.boolean(),
	},
	{ publicFields: ['text', 'amount', 'maybe', 'flag'] },
)
const schema = defineSchema({ items: items.table.index('by_text', ['text']) })
const relations = defineRelations({ items }, () => ({}))
const engine = createQueryEngine({ schema, relations }, { cursor: { version: '1', currentKeyId: 'x', keys: { x: new Uint8Array(64).fill(5) } } })
const endpoint = queryGeneric({
 args: { filters: contract.schema.validator, paginationOpts: paginationOptsValidator },
 handler: (ctx, args) => engine({ db: registerQueryReader(ctx.db, ctx.db, { scope: { mode: 'trusted', principal: 'fixture', organization: null, tenant: null, role: null }, rules: {}, defaultPolicy: 'allow' }) }).items.orderBy('by_text').paginate({ filters: args.filters, cursor: args.paginationOpts.cursor, numItems: args.paginationOpts.numItems }),
})
const cases: SharedFilters<typeof fields>[] = [
	{},
	{ text: 'A' },
	{ text: { in: ['A', 'b'] } },
	{ text: { gt: 'A' } },
	{ text: { gte: 'b' } },
	{ text: { lt: 'b' } },
	{ text: { lte: 'b' } },
	{ amount: 1n },
	{ amount: 1 },
	{ amount: { in: [1n, 1] } },
	{ amount: { gt: 0n } },
	{ amount: { gte: 1n } },
	{ amount: { lt: 2 } },
	{ amount: { lte: 1 } },
	{ maybe: null },
	{ maybe: { exists: true } },
	{ maybe: { exists: false } },
	{ maybe: { in: [null, 'x'] } },
	{ flag: false },
	{ and: [{ text: { gte: 'A' } }, { flag: true }] },
	{ or: [{ maybe: null }, { amount: 1n }] },
	{ not: { text: 'A' } },
	{ fields: { text: 'b' } },
]
test.each(cases)(
	'client scalar evaluation agrees with the real browse engine case %#',
	async (filters) => {
		const t = convexTest(schema, {
			'./items.ts': async () => ({ endpoint }),
			'./_generated/server.ts': async () => ({}),
		})
		const docs = [
			{ text: 'A', amount: 1n, flag: true },
			{ text: 'b', amount: 1, maybe: null, flag: false },
			{ text: 'é', amount: 2n, maybe: 'x', flag: true },
			{ text: '😀', amount: 3, flag: false },
		]
		await t.run(async (ctx) => {
			for (const doc of docs) await ctx.db.insert('items', doc)
		})
		const result = await t.query(makeFunctionReference<'query'>('items:endpoint'), {
			filters,
			paginationOpts: { numItems: 25, cursor: null },
		})
		expect(result.isDone).toBe(true)
		expect(result.page.map((row: { text: string }) => row.text).sort()).toEqual(
			docs
				.filter((doc) => contract.evaluate(filters, doc))
				.map((doc) => doc.text)
				.sort(),
		)
	},
)
test('array-valued fields and array predicates are unsupported rather than coerced', () => {
	expect(() => defineFilterContract({ tags: v.array(v.string()) })).toThrow(
		'Unsupported shared scalar',
	)
	// SAFETY: deliberately inject an invalid array predicate at the runtime parser boundary.
	expect(() => contract.evaluate({ text: ['A'] } as never, { text: 'A' })).toThrow()
})
