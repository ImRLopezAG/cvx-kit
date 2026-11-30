/* oxlint-disable anti-slop/no-reflect-get, anti-slop/no-reflect-apply -- Test-only transparent native query instrumentation counts rows before authorization without changing query semantics. */
// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import { defineSchema, makeFunctionReference, type GenericDocument } from 'convex/server'
import { v } from 'convex/values'
import { k } from '../src/k'
import { kTable } from '../src/table'
import { defineRelations } from '../src/relations'
import { defineFilterContract } from '../src/filters'
import { browseQuery } from '../src/querying'
import { registerQueryReader } from '../src/querying/security'
import { createTenantRules } from '../src/tenancy'

/** Count actual documents yielded by the raw index, before managed authorization. */
function counted<Q extends object>(query: Q, record: (row: GenericDocument) => void): Q {
	return new Proxy(query, {
		get(target, key) {
			if (key === Symbol.asyncIterator)
				return async function* () {
					// SAFETY: applied only to native Convex index queries, which are async document iterables.
					for await (const row of target as Q & AsyncIterable<GenericDocument>) {
						record(row)
						yield row
					}
				}
			const member = Reflect.get(target, key)
			if (member instanceof Function) {
				// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Forward the native query method arguments unchanged.
				return (...args: unknown[]) => {
					const next = Reflect.apply(member, target, args)
					return ['withIndex', 'order', 'fullTableScan', 'filter'].includes(String(key))
						? counted(next, record)
						: next
				}
			}
			return member
		},
	})
}

test('tenant authorization filters raw reads; a fixed tenant prefix constrains the index before reads', async () => {
	const items = kTable(
		'items',
		{ tenant: k.string(), score: k.number() },
		{ publicFields: ['score'] },
	)
	const schema = defineSchema({
		items: items.table.index('by_score', ['score']).index('by_tenant_score', ['tenant', 'score']),
	})
	const relations = defineRelations({ items }, () => ({}))
	const reads = { broad: new Array<string>(), prefixed: new Array<string>() }
	const endpoint = (label: 'broad' | 'prefixed') =>
		browseQuery({
			schema,
			relations,
			table: 'items',
			contract: defineFilterContract({ tenant: v.string(), score: v.number() }),
			index: label === 'broad' ? 'by_score' : 'by_tenant_score',
			constraints: label === 'broad' ? {} : { tenant: 'A' },
			cursor: { version: '1', currentKeyId: 'test', keys: { test: new Uint8Array(64).fill(7) } },
			context: (ctx) => {
				const raw = new Proxy(ctx.db, {
					get(target, key) {
						if (key === 'query')
							return (table: 'items') =>
								counted(target.query(table), (row) => reads[label]!.push(String(row.tenant)))
						const member = Reflect.get(target, key)
						return member instanceof Function ? member.bind(target) : member
					},
				})
				return {
					db: registerQueryReader(raw, ctx.db, {
						scope: {
							mode: 'authenticated',
							principal: 'userA',
							organization: 'A',
							tenant: 'A',
							role: null,
						},
						rules: createTenantRules('A', ['items']),
						defaultPolicy: 'deny',
					}),
				}
			},
		})
	const t = convexTest(schema, {
		'./items.ts': async () => ({ broad: endpoint('broad'), prefixed: endpoint('prefixed') }),
		'./_generated/server.ts': async () => ({}),
	})
	await t.run(async (ctx) => {
		for (let score = 0; score < 40; score++)
			await ctx.db.insert('items', { tenant: score % 2 ? 'A' : 'B', score })
	})
	for (const label of ['broad', 'prefixed'] as const) {
		const result = await t.query(makeFunctionReference<'query'>(`items:${label}`), {
			paginationOpts: { numItems: 100, cursor: null },
		})
		expect(result.page).toHaveLength(20)
		expect(result.isDone).toBe(true)
	}
	expect(reads.broad).toHaveLength(40)
	expect(reads.broad.filter((tenant) => tenant === 'B')).toHaveLength(20)
	expect(reads.prefixed).toHaveLength(20)
	expect(reads.prefixed).not.toContain('B')
})
