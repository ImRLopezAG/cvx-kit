// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	makeFunctionReference,
	type GenericMutationCtx,
	type DataModelFromSchemaDefinition,
} from 'convex/server'
import { k } from '../src/k'
import { kTable } from '../src/table'
import { defineRelations } from '../src/relations'
import { tableMutation, syncReceipts } from '../src/querying'

const items = kTable(
	'items',
	{ name: k.string(), score: k.number(), owner: k.string() },
	{ publicFields: ['name', 'score'] },
)
const receipts = syncReceipts()
const schema = defineSchema({ items: items.table, syncReceipts: receipts.table })
const relations = defineRelations({ items, syncReceipts: receipts }, () => ({}))
const context = async (host: GenericMutationCtx<DataModelFromSchemaDefinition<typeof schema>>) => {
	const viewer = await host.auth.getUserIdentity()
	if (!viewer) throw new Error('Access refused')
	return { db: host.db, scope: viewer.subject }
}
const base = {
	schema,
	relations,
	table: 'items' as const,
	receipts: 'syncReceipts' as const,
	context,
	lifetimeMs: 60_000,
}
const token = () => {
	const issuedAt = Date.now()
	return { key: `${issuedAt}:${crypto.randomUUID()}`, issuedAt }
}

test('tableMutation owns atomic insert and returns the same receipt without applying twice', async () => {
	const insert = tableMutation({
		...base,
		operation: 'insert',
		fields: { name: k.string(), score: k.number() },
		server: { owner: () => 'server' },
	})
	const t = convexTest(schema, {
		'./items.ts': async () => ({ insert }),
		'./_generated/server.ts': async () => ({}),
	})
	const client = t.withIdentity({ subject: 'alice' })
	const ref = makeFunctionReference<'mutation'>('items:insert')
	const args = { name: 'first', score: 2, _sync: token() }
	const id = await client.mutation(ref, args)
	expect(await client.mutation(ref, args)).toBe(id)
	expect(await t.run((ctx) => ctx.db.query('items').collect())).toMatchObject([
		{ name: 'first', owner: 'server' },
	])
	expect(await t.run((ctx) => ctx.db.query('items').collect())).toHaveLength(1)
	expect(await t.run((ctx) => ctx.db.query('syncReceipts').collect())).toHaveLength(1)
})

test('replay conflicts, expires even after receipt deletion, authorizes hits and isolates viewers', async () => {
	const insert = tableMutation({
		...base,
		operation: 'insert',
		fields: { name: k.string(), score: k.number() },
		server: { owner: (scope) => scope },
	})
	const t = convexTest(schema, {
		'./items.ts': async () => ({ insert }),
		'./_generated/server.ts': async () => ({}),
	})
	const a = t.withIdentity({ subject: 'alice' }),
		b = t.withIdentity({ subject: 'bob' })
	const ref = makeFunctionReference<'mutation'>('items:insert')
	const args = { name: 'first', score: 2, _sync: token() }
	const id = await a.mutation(ref, args)
	await expect(a.mutation(ref, { ...args, score: 3 })).rejects.toThrow('different input')
	await expect(t.mutation(ref, args)).rejects.toThrow('Access refused')
	expect(await b.mutation(ref, args)).not.toBe(id)
	await t.run(async (ctx) => {
		for (const row of await ctx.db.query('syncReceipts').collect()) await ctx.db.delete(row._id)
	})
	await expect(
		a.mutation(ref, { ...args, _sync: { ...args._sync, issuedAt: Date.now() - 60_001 } }),
	).rejects.toThrow('expired')
	expect(await t.run((ctx) => ctx.db.query('items').collect())).toHaveLength(2)
})

test('patch and remove constrain target rows and only expose declared args to the adapter', async () => {
	const seen: object[] = []
	const common = {
		...base,
		context: (
			host: Parameters<typeof context>[0],
			args: { readonly score?: number; readonly id?: string },
		) => {
			seen.push(args)
			return context(host)
		},
		constraints: { owner: 'alice' },
	}
	const patch = tableMutation({ ...common, operation: 'patch', fields: { score: k.number() } })
	const remove = tableMutation({ ...common, operation: 'remove', fields: {} })
	const t = convexTest(schema, {
		'./items.ts': async () => ({ patch, remove }),
		'./_generated/server.ts': async () => ({}),
	})
	const a = t.withIdentity({ subject: 'alice' })
	const [own, foreign] = await t.run(async (ctx) =>
		Promise.all(
			['alice', 'bob'].map((owner) => ctx.db.insert('items', { name: owner, score: 0, owner })),
		),
	)
	await a.mutation(makeFunctionReference<'mutation'>('items:patch'), {
		id: own,
		score: 4,
		_sync: token(),
	})
	await expect(
		a.mutation(makeFunctionReference<'mutation'>('items:patch'), {
			id: foreign,
			score: 4,
			_sync: token(),
		}),
	).rejects.toThrow('Access refused')
	await a.mutation(makeFunctionReference<'mutation'>('items:remove'), { id: own, _sync: token() })
	expect(await t.run((ctx) => ctx.db.query('items').collect())).toMatchObject([
		{ owner: 'bob', score: 0 },
	])
	expect(seen.every((args) => !('_sync' in args))).toBe(true)
	expect(seen[0]).toMatchObject({ id: own, score: 4 })
})

test('constructor rejects hidden effects, transforms, undeclared fields and server overrides', () => {
	const good = { ...base, operation: 'patch' as const, fields: { name: k.string() } }
	for (const extra of [
		{ handler: () => {} },
		{ fields: { name: k.string().trim() } },
		{ fields: { missing: k.string() } },
		{ fields: { name: k.number() } },
		{ server: { name: () => 'override' } },
		{ constraints: { name: 'override' } },
		{ fields: JSON.parse('{"__proto__":{}}') },
	]) {
		expect(() => tableMutation({ ...good, ...extra })).toThrow()
	}
})

test('an expired key cannot acquire a new lifetime after receipts are collected', async () => {
	const insert = tableMutation({
		...base,
		operation: 'insert',
		fields: { name: k.string(), score: k.number() },
		server: { owner: () => 'server' },
	})
	const t = convexTest(schema, {
		'./items.ts': async () => ({ insert }),
		'./_generated/server.ts': async () => ({}),
	}).withIdentity({ subject: 'alice' })
	const key = `${Date.now() - 61_000}:${crypto.randomUUID()}`
	await expect(
		t.mutation(makeFunctionReference<'mutation'>('items:insert'), {
			name: 'first',
			score: 2,
			_sync: { key, issuedAt: Date.now() },
		}),
	).rejects.toThrow('expired')
})

test('tableMutation requires native schema ownership and a non-reserved id argument', () => {
	const other = kTable('items', { name: k.string(), score: k.number(), owner: k.string() })
	expect(() =>
		tableMutation({
			...base,
			schema: defineSchema({ items: other.table }),
			operation: 'patch',
			fields: { name: k.string() },
		}),
	).toThrow('ownership')
	for (const idArg of ['_sync', '_id', '_creationTime', '__proto__', 'constructor', 'name'])
		expect(() =>
			tableMutation({ ...base, idArg, operation: 'patch', fields: { name: k.string() } }),
		).toThrow()
})

test('write discovery includes native validators and their top-level optionality', async () => {
	const { tableMutationMetadata } = await import('../src/querying')
	const endpoint = tableMutation({ ...base, operation: 'patch', fields: { name: k.string() } })
	expect(await tableMutationMetadata(endpoint)).toMatchObject({
		validators: { name: { json: { type: 'string' }, optional: false } },
	})
})
