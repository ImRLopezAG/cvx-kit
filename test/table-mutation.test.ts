/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-runtime-typeof -- Real-handler regression fixtures erase native overloaded client signatures only at their transport boundary. */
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
import { tableMutation, syncReceipts, tableMutationMetadata } from '../src/querying'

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
const token = async (endpoint: Parameters<typeof tableMutationMetadata>[0]) => {
	const issuedAt = Date.now()
	return {
		key: `${issuedAt}:${crypto.randomUUID()}`,
		issuedAt,
		fingerprint: (await tableMutationMetadata(endpoint))!.fingerprint,
	}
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
	const args = { name: 'first', score: 2, _sync: await token(insert) }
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
	const args = { name: 'first', score: 2, _sync: await token(insert) }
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
		_sync: await token(patch),
	})
	await expect(
		a.mutation(makeFunctionReference<'mutation'>('items:patch'), {
			id: foreign,
			score: 4,
			_sync: await token(patch),
		}),
	).rejects.toThrow('Access refused')
	await a.mutation(makeFunctionReference<'mutation'>('items:remove'), {
		id: own,
		_sync: await token(remove),
	})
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
			_sync: {
				key,
				issuedAt: Date.now(),
				fingerprint: (await tableMutationMetadata(insert))!.fingerprint,
			},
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

test('review12 stale client manifest cannot replay old patch as newly deployed remove', async () => {
	const { createSync } = await import('../src/sync')
	const { unsafeTrustGeneratedSyncManifest } = await import('../src/filters')
	const { tableMutationMetadata } = await import('../src/querying')
	const old = tableMutation({
		...base,
		operation: 'patch',
		fields: {},
		server: { score: () => 1 },
		version: '1',
	})
	const replacement = tableMutation({ ...base, operation: 'remove', fields: {}, version: '2' })
	const t = convexTest(schema, {
		'./items.ts': async () => ({ write: replacement }),
		'./_generated/server.ts': async () => ({}),
	})
	const id = await t.run((c) => c.db.insert('items', { name: 'keep', score: 0, owner: 'alice' }))
	const a = t.withIdentity({ subject: 'alice' })
	let online = false
	const sync = createSync({
		scope: 'alice',
		manifest: unsafeTrustGeneratedSyncManifest({
			'items:write': (await tableMutationMetadata(old))!,
		}),
		client: {
			mutation: a.mutation,
			query: a.query,
			connectionState: () => ({ isWebSocketConnected: online }),
		} as any,
	})
	const result = sync
		.mutation(makeFunctionReference<'mutation'>('items:write'), { id })
		.catch((e) => e)
	await sync.flushWrites()
	online = true
	await sync.flushWrites()
	expect(await result).toBeInstanceOf(Error)
	expect(sync.getWriteState().failed[0]?.originalArgs).toEqual({ id })
	const row = await t.run((c) => c.db.get(id))
	await sync.close()
	expect(row).not.toBeNull()
})

test('missing or mismatched fingerprint rejects before trusted adapter and hook side effects', async () => {
	let calls = 0
	const write = tableMutation({
		...base,
		operation: 'patch',
		fields: {},
		context: async (host) => {
			calls++
			return context(host)
		},
		before: () => {
			calls++
		},
	})
	const t = convexTest(schema, {
		'./items.ts': async () => ({ write }),
		'./_generated/server.ts': async () => ({}),
	})
	const id = await t.run((c) => c.db.insert('items', { name: 'keep', score: 0, owner: 'alice' }))
	for (const fingerprint of [undefined, 'old'])
		await expect(
			t.mutation(makeFunctionReference<'mutation'>('items:write'), {
				id,
				_sync: { ...(await token(write)), fingerprint },
			}),
		).rejects.toThrow('fingerprint mismatch')
	expect(calls).toBe(0)
	expect(await t.run((c) => c.db.query('syncReceipts').collect())).toEqual([])
})

test.each([1n, new Uint8Array([1, 2, 255]).buffer, NaN, -0])(
	'constraint metadata survives manifest JSON and native queue encoding: %s',
	async (value) => {
		const { jsonToConvex } = await import('convex/values')
		const { encodeWriteValue, decodeWriteValue } = await import('../src/sync/write-queue')
		const boundary = kTable('native', {
			tenant:
				typeof value === 'bigint'
					? k.int64()
					: value instanceof ArrayBuffer
						? k.bytes()
						: k.number(),
		})
		const localSchema = defineSchema({ native: boundary.table, syncReceipts: receipts.table })
		const localRelations = defineRelations({ native: boundary, syncReceipts: receipts }, () => ({}))
		const endpoint = tableMutation({
			schema: localSchema,
			relations: localRelations,
			table: 'native',
			operation: 'insert',
			fields: {},
			constraints: { tenant: value },
			receipts: 'syncReceipts',
			lifetimeMs: 60000,
			context: (host) => ({ db: host.db, scope: 'a' }),
		})
		const metadata = JSON.parse(JSON.stringify(await tableMutationMetadata(endpoint)))
		expect(jsonToConvex(metadata.constraints)).toEqual({ tenant: value })
		expect(decodeWriteValue(encodeWriteValue({ tenant: value }))).toEqual({ tenant: value })
	},
)

test('bounded write fields validate on server and before client prediction or admission', async () => {
	const { createSync } = await import('../src/sync')
	const { unsafeTrustGeneratedSyncManifest } = await import('../src/filters')
	const endpoint = tableMutation({
		...base,
		operation: 'patch',
		fields: {
			name: k
				.string()
				.min(1)
				.max(3)
				.regex(/^[a-z😀]+$/u),
			score: k.number().min(0).max(10),
		},
	})
	const t = convexTest(schema, {
		'./items.ts': async () => ({ endpoint }),
		'./_generated/server.ts': async () => ({}),
	}).withIdentity({ subject: 'alice' })
	const id = await t.run((ctx) => ctx.db.insert('items', { name: 'old', score: 0, owner: 'alice' }))
	const ref = makeFunctionReference<'mutation'>('items:endpoint')
	await t.mutation(ref, { id, name: '😀😀😀', score: 10, _sync: await token(endpoint) })
	const definition = (await tableMutationMetadata(endpoint))!
	let sends = 0
	const sync = createSync({
		scope: 'alice',
		manifest: unsafeTrustGeneratedSyncManifest({ 'items:endpoint': definition }),
		client: {
			mutation: async () => {
				sends++
				return null
			},
			query: async () => null,
		} as any,
	})
	for (const fields of [
		{ name: 'long' },
		{ name: 'A' },
		{ name: '' },
		{ score: -1 },
		{ score: 11 },
	]) {
		const input = { id, name: 'ok', score: 1, ...fields }
		await expect(t.mutation(ref, { ...input, _sync: await token(endpoint) })).rejects.toThrow()
		await expect(sync.mutation(ref, input)).rejects.toThrow(/items:endpoint.*(name|score)/)
		expect(sync.getWriteState().pendingCount).toBe(0)
	}
	expect(sends).toBe(0)
	await sync.mutation(ref, { id, name: 'ok', score: 5 })
	expect(sends).toBe(1)
	const changed = tableMutation({
		...base,
		operation: 'patch',
		fields: { name: k.string().max(4) },
	})
	const original = tableMutation({
		...base,
		operation: 'patch',
		fields: { name: k.string().max(3) },
	})
	expect((await tableMutationMetadata(changed))!.fingerprint).not.toBe(
		(await tableMutationMetadata(original))!.fingerprint,
	)
	await sync.close()
})

test.each([
	['unsupported option', { handler: () => {} }, /tableMutation table "items".*handler/],
	['operation', { operation: 'upsert' }, /tableMutation table "items".*operation.*upsert/],
	['lifetime', { lifetimeMs: 0 }, /tableMutation table "items".*lifetimeMs/],
	['id argument', { idArg: 'name' }, /tableMutation table "items".*id.*name/],
	[
		'unknown field',
		{ fields: { absent: k.string() } },
		/tableMutation table "items".*[Uu]nknown.*absent/,
	],
	['field type', { fields: { name: k.number() } }, /tableMutation table "items".*name.*storage/],
	['transform', { fields: { name: k.string().trim() } }, /tableMutation table "items".*name.*trim/],
	[
		'callback refinement',
		{ fields: { name: k.string().refine(() => true) } },
		/tableMutation table "items".*name.*refine/,
	],
	['overlap', { server: { name: () => 'x' } }, /tableMutation table "items".*predictable.*name/],
	[
		'server constraint overlap',
		{ server: { owner: () => 'x' }, constraints: { owner: 'x' } },
		/tableMutation table "items".*constraints.*owner/,
	],
	['remove fields', { operation: 'remove' }, /tableMutation table "items".*remove.*name/],
])('definition diagnostic identifies %s', (_name, extra, message) => {
	expect(() =>
		tableMutation({ ...base, operation: 'patch', fields: { name: k.string() }, ...extra } as any),
	).toThrow(message)
})

test.each([
	['exact unicode length', k.string().length(2), '😀a', '😀ab'],
	['exclusive lower bound', k.number().gt(0), 1, 0],
	['exclusive upper bound', k.number().lt(5), 4, 5],
	['integer root', k.int(), 1, 1.5],
	['integer refinement', k.number().int(), 1, 1.5],
	['safe refinement', k.number().safe(), 1, Number.MAX_SAFE_INTEGER + 1],
	['finite refinement', k.number().finite(), 1, Infinity],
	['int64 bounds', k.int64().min(1n).max(3n), 2n, 4n],
	['array bounds', k.array(k.string()).min(1).max(2), ['a'], ['a', 'b', 'c']],
	['nullable check', k.string().max(2).nullable(), null, 'long'],
	['optional check', k.string().max(2).optional(), undefined, 'long'],
])(
	'portable %s agrees at client admission and the real server',
	async (_label, field, valid, invalid) => {
		const { createSync } = await import('../src/sync')
		const { unsafeTrustGeneratedSyncManifest } = await import('../src/filters')
		const rows = kTable('bounded', { value: field })
		const localSchema = defineSchema({ bounded: rows.table, syncReceipts: receipts.table })
		const localRelations = defineRelations({ bounded: rows, syncReceipts: receipts }, () => ({}))
		const endpoint = tableMutation({
			schema: localSchema,
			relations: localRelations,
			table: 'bounded',
			operation: 'patch',
			fields: { value: field },
			receipts: 'syncReceipts',
			lifetimeMs: 60_000,
			context: (host) => ({ db: host.db, scope: 'alice' }),
		})
		const t = convexTest(localSchema, {
			'./bounded.ts': async () => ({ endpoint }),
			'./_generated/server.ts': async () => ({}),
		})
		const id = await t.run((ctx) => ctx.db.insert('bounded', { value: valid }))
		const ref = makeFunctionReference<'mutation'>('bounded:endpoint')
		const args = valid === undefined ? { id } : { id, value: valid }
		await t.mutation(ref, { ...args, _sync: await token(endpoint) })
		await expect(
			t.mutation(ref, { id, value: invalid, _sync: await token(endpoint) }),
		).rejects.toThrow()
		let sends = 0
		const sync = createSync({
			scope: 'alice',
			manifest: unsafeTrustGeneratedSyncManifest({
				'bounded:endpoint': (await tableMutationMetadata(endpoint))!,
			}),
			client: {
				mutation: async () => {
					sends++
					return null
				},
				query: async () => null,
			} as any,
		})
		await expect(sync.mutation(ref, { id, value: invalid })).rejects.toThrow(
			/bounded:endpoint.*value/,
		)
		expect(sends).toBe(0)
		await sync.mutation(ref, args)
		expect(sends).toBe(1)
		await sync.close()
	},
)
