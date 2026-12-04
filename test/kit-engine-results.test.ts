// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { convexTest } from 'convex-test'
import {
	defineSchema,
	defineTable,
	mutationGeneric,
	makeFunctionReference,
	type GenericMutationCtx,
	type GenericDataModel,
} from 'convex/server'
import { v, type Value } from 'convex/values'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { Effect } from 'effect'
import { kCustomMutation } from '../src/registration'
import { effectApiBuilder } from '../src/modules/effect/api'
import { applySyncEngineEffect } from '../src/modules/effect/sync'
import {
	applySyncEngine,
	syncEngineMutation,
	syncEngineTable,
	syncEngineKTable,
} from '../src/sync/server'

const envelope = { clientId: 'device', seq: 1 }
const args = {
	value: v.any(),
	_sync: v.optional(v.object({ clientId: v.string(), seq: v.number() })),
}
type FixtureResult =
	| string
	| number
	| { text: string; integer: bigint; bytes: ArrayBuffer; list: (null | boolean | number)[] }
let calls = 0
const handler = async (
	ctx: GenericMutationCtx<GenericDataModel>,
	input: { value: FixtureResult },
) => {
	calls++
	await ctx.db.insert('writes', { value: input.value ?? null })
	return input.value
}
const native = syncEngineMutation(mutationGeneric)({ args: { value: v.any() }, handler })
const custom = syncEngineMutation(kCustomMutation(mutationGeneric, NoOp))({
	args: { value: v.any() },
	handler,
})
const effect = syncEngineMutation(effectApiBuilder(mutationGeneric, {}))({
	args: { value: v.any() },
	handler: (ctx, input) => Effect.promise(() => handler(ctx, input)),
})
const direct = mutationGeneric({
	args,
	handler: (ctx, input) =>
		applySyncEngine(ctx, input._sync, () => handler(ctx, input), { args: input }),
})
const bridge = effectApiBuilder(
	mutationGeneric,
	{},
)({
	args,
	handler: (ctx, input) =>
		applySyncEngineEffect(
			ctx,
			input._sync,
			Effect.promise(() => handler(ctx, input)),
			{ args: input },
		),
})
const consumedBuilder = kCustomMutation(mutationGeneric, {
	args: { token: v.object({ code: v.string() }) },
	input: async (_ctx, args) => {
		args.token.code = args.token.code.trim()
		return { ctx: {}, args: {} }
	},
})
const consumed = syncEngineMutation(consumedBuilder)({ args: { value: v.any() }, handler })
const consumedEffect = syncEngineMutation(
	effectApiBuilder(consumedBuilder, { context: () => ({ extra: true }) }),
)({ args: { value: v.any() }, handler: (ctx, input) => Effect.promise(() => handler(ctx, input)) })
let retain = true
let permission = true
const controlled = syncEngineMutation(mutationGeneric, {
	get retainResults() {
		return retain
	},
})({
	args: { value: v.any() },
	handler: (ctx, input) => {
		if (!permission) throw new Error('permission revoked')
		return handler(ctx, input)
	},
})
const noArgs = mutationGeneric({
	args,
	handler: (ctx, input) => applySyncEngine(ctx, input._sync, () => handler(ctx, input)),
})
const noMeta = mutationGeneric({
	args,
	handler: (ctx, input) =>
		applySyncEngine({ db: ctx.db, auth: ctx.auth }, input._sync, () => handler(ctx, input), {
			args: input,
		}),
})
const unknownMeta = mutationGeneric({
	args,
	handler: (ctx, input) =>
		applySyncEngine(
			{
				...ctx,
				meta: {
					getFunctionMetadata: async () => {
						throw new Error('Unknown async operation 1.0/getFunctionMetadata')
					},
				},
			},
			input._sync,
			() => handler(ctx, input),
			{ args: input },
		),
})
const brokenMeta = mutationGeneric({
	args,
	handler: (ctx, input) =>
		applySyncEngine(
			{
				...ctx,
				meta: {
					getFunctionMetadata: async () => {
						throw new Error('database unavailable')
					},
				},
			},
			input._sync,
			() => handler(ctx, input),
			{ args: input },
		),
})
const directOff = mutationGeneric({
	args,
	handler: (ctx, input) =>
		applySyncEngine(ctx, input._sync, () => handler(ctx, input), {
			args: input,
			retainResults: false,
		}),
})
const bridgeOff = effectApiBuilder(
	mutationGeneric,
	{},
)({
	args,
	handler: (ctx, input) =>
		applySyncEngineEffect(
			ctx,
			input._sync,
			Effect.promise(() => handler(ctx, input)),
			{ args: input, retainResults: false },
		),
})
const bridgeNoArgs = effectApiBuilder(
	mutationGeneric,
	{},
)({
	args,
	handler: (ctx, input) =>
		applySyncEngineEffect(
			ctx,
			input._sync,
			Effect.promise(() => handler(ctx, input)),
		),
})
const voidResult = syncEngineMutation(mutationGeneric)({ args: {}, handler: () => undefined })
const failure = syncEngineMutation(mutationGeneric)({
	args: {},
	handler: async (ctx) => {
		await ctx.db.insert('writes', { value: 'rolled back' })
		throw new Error('refused')
	},
})
const hookFailure = syncEngineMutation(
	kCustomMutation(mutationGeneric, {
		...NoOp,
		input: async () => ({
			ctx: {},
			args: {},
			onSuccess: async () => {
				throw new Error('hook refused')
			},
		}),
	}),
)({
	args: {},
	handler: async (ctx) => {
		await ctx.db.insert('writes', { value: 'hook' })
		return 17
	},
})
const invalidResult = syncEngineMutation(mutationGeneric)({
	args: {},
	handler: async (ctx) => {
		await ctx.db.insert('writes', { value: 'invalid return' })
		return () => 'not a Convex Value'
	},
})
const modules = {
	'./_generated/api.ts': async () => ({}),
	'./results.ts': async () => ({
		native,
		consumed,
		consumedEffect,
		controlled,
		noArgs,
		noMeta,
		unknownMeta,
		brokenMeta,
		directOff,
		bridgeOff,
		bridgeNoArgs,
		custom,
		effect,
		direct,
		bridge,
		voidResult,
		failure,
		hookFailure,
		invalidResult,
	}),
}
function backend(kit = false, schemaValidation = true) {
	const db = convexTest(
		defineSchema(
			{
				sync_engine: kit ? syncEngineKTable().table : syncEngineTable(),
				writes: defineTable({ value: v.any() }),
			},
			{ schemaValidation },
		),
		modules,
	)
	return { db, alice: db.withIdentity({ subject: 'alice' }) }
}
function ref(name: string) {
	return makeFunctionReference<'mutation', any, any>(`results:${name}`)
}
async function acknowledgement(promise: Promise<unknown>) {
	try {
		await promise
		throw new Error('expected duplicate')
	} catch (error) {
		expect(error).toHaveProperty('data._sync', 'already-applied')
		// SAFETY: the assertion above checked the Convex protocol error data before inspecting it.
		return (error as { data: Record<string, Value> }).data
	}
}
for (const name of ['native', 'custom', 'effect', 'direct', 'bridge'])
	for (const kit of [false, true])
		test(`${name}, kit schema ${kit}: duplicate returns exact original result without applying again`, async () => {
			calls = 0
			const { db, alice } = backend(kit)
			const value = {
				text: 'original',
				integer: 5n,
				bytes: new Uint8Array([1, 2, 255]).buffer,
				list: [null, false, 0],
			}
			expect(await alice.mutation(ref(name), { value, _sync: envelope })).toEqual(value)
			const ack = await acknowledgement(alice.mutation(ref(name), { value, _sync: envelope }))
			expect(ack).toEqual({ _sync: 'already-applied', ...envelope, result: value })
			expect(calls).toBe(1)
			expect(await db.run((ctx) => ctx.db.query('writes').collect())).toHaveLength(1)
		})

test('undefined handler result replays as Convex null', async () => {
	const { alice } = backend()
	expect(await alice.mutation(ref('voidResult'), { _sync: envelope })).toBeNull()
	expect(
		await acknowledgement(alice.mutation(ref('voidResult'), { _sync: envelope })),
	).toHaveProperty('result', null)
})
test('legacy rows and skipped sequences acknowledge without inventing a result', async () => {
	const { db, alice } = backend()
	await db.run((ctx) =>
		ctx.db.insert('sync_engine', {
			subject: 'alice',
			clientId: 'device',
			lastSeq: 2,
			updatedAt: 0,
		}),
	)
	for (const seq of [1, 2])
		expect(
			await acknowledgement(
				alice.mutation(ref('native'), { value: seq, _sync: { ...envelope, seq } }),
			),
		).not.toHaveProperty('result')
})
test('rolling FIFO keeps the last eight applied sequences including oversized results', async () => {
	const { db, alice } = backend()
	for (let seq = 1; seq <= 10; seq++)
		await alice.mutation(ref('native'), {
			value: seq === 10 ? 'x'.repeat(8193) : seq,
			_sync: { ...envelope, seq },
		})
	for (let seq = 1; seq <= 10; seq++) {
		const ack = await acknowledgement(
			alice.mutation(ref('native'), { value: seq, _sync: { ...envelope, seq } }),
		)
		if (seq >= 3 && seq < 10) expect(ack.result).toBe(seq)
		else expect(ack).not.toHaveProperty('result')
	}
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows[0]).toHaveProperty('results')
	expect(rows[0].results?.map((entry: { seq: number }) => entry.seq)).toEqual([
		3, 4, 5, 6, 7, 8, 9, 10,
	])
})
test('result byte limit uses serialized UTF-8 bytes and accepts exactly 8 KiB', async () => {
	const { alice } = backend()
	for (const [seq, value, retained] of [
		[1, 'x'.repeat(8190), true],
		[2, 'x'.repeat(8191), false],
		[3, '😀'.repeat(2048), false],
	] as const) {
		expect(await alice.mutation(ref('native'), { value, _sync: { ...envelope, seq } })).toBe(value)
		const ack = await acknowledgement(
			alice.mutation(ref('native'), { value, _sync: { ...envelope, seq } }),
		)
		expect(Object.hasOwn(ack, 'result')).toBe(retained)
	}
})
for (const name of ['failure', 'hookFailure'])
	test(`${name} rolls back business writes and ledger`, async () => {
		const { db, alice } = backend()
		await expect(alice.mutation(ref(name), { _sync: envelope })).rejects.toThrow('refused')
		expect(await db.run((ctx) => ctx.db.query('writes').collect())).toEqual([])
		expect(await db.run((ctx) => ctx.db.query('sync_engine').collect())).toEqual([])
	})
test('results is reserved in trusted scope schema', () => {
	expect(() => syncEngineTable({ fields: { results: v.string() } })).toThrow(
		'reserves field results',
	)
})

test('invalid returned values reject and roll back writes plus ledger', async () => {
	const { db, alice } = backend()
	await expect(alice.mutation(ref('invalidResult'), { _sync: envelope })).rejects.toThrow()
	expect(await db.run((ctx) => ctx.db.query('writes').collect())).toEqual([])
	expect(await db.run((ctx) => ctx.db.query('sync_engine').collect())).toEqual([])
})
test('same device and sequence cannot disclose another authenticated subject result', async () => {
	const { db, alice } = backend()
	const bob = db.withIdentity({ subject: 'bob' })
	await alice.mutation(ref('native'), { value: 'alice private', _sync: envelope })
	await bob.mutation(ref('native'), { value: 'bob private', _sync: envelope })
	expect(
		(
			await acknowledgement(
				alice.mutation(ref('native'), { value: 'alice private', _sync: envelope }),
			)
		).result,
	).toBe('alice private')
	expect(
		(await acknowledgement(bob.mutation(ref('native'), { value: 'bob private', _sync: envelope })))
			.result,
	).toBe('bob private')
})
test('skipped sequences never borrow the nearest retained result', async () => {
	const { alice } = backend()
	await alice.mutation(ref('native'), { value: 'one', _sync: envelope })
	await alice.mutation(ref('native'), { value: 'three', _sync: { ...envelope, seq: 3 } })
	expect(
		await acknowledgement(
			alice.mutation(ref('native'), { value: '', _sync: { ...envelope, seq: 2 } }),
		),
	).not.toHaveProperty('result')
})

test('a failed later sequence preserves the earlier committed result and high-water mark', async () => {
	const { db, alice } = backend()
	await alice.mutation(ref('native'), { value: 'committed', _sync: envelope })
	await expect(
		alice.mutation(ref('hookFailure'), { _sync: { ...envelope, seq: 2 } }),
	).rejects.toThrow('hook refused')
	expect(
		(await acknowledgement(alice.mutation(ref('native'), { value: 'committed', _sync: envelope })))
			.result,
	).toBe('committed')
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows[0].lastSeq).toBe(1)
	expect(await db.run((ctx) => ctx.db.query('writes').collect())).toHaveLength(1)
})

for (const name of ['native', 'custom', 'effect', 'direct', 'bridge'])
	test(`${name}: mismatched arguments never replay a result`, async () => {
		const { alice } = backend()
		await alice.mutation(ref(name), { value: 'private', _sync: envelope })
		expect(
			await acknowledgement(alice.mutation(ref(name), { value: 'other', _sync: envelope })),
		).not.toHaveProperty('result')
	})
test('same sequence on a different server function never replays a result', async () => {
	const { alice } = backend()
	await alice.mutation(ref('native'), { value: 'private', _sync: envelope })
	expect(
		await acknowledgement(alice.mutation(ref('custom'), { value: 'private', _sync: envelope })),
	).not.toHaveProperty('result')
})
test('retained results expire at sixty seconds while deduplication survives', async () => {
	const clock = vi.spyOn(Date, 'now').mockReturnValue(100000)
	try {
		const { alice } = backend()
		const input = { value: 'private', _sync: envelope }
		await alice.mutation(ref('native'), input)
		clock.mockReturnValue(159999)
		expect(await acknowledgement(alice.mutation(ref('native'), input))).toHaveProperty(
			'result',
			'private',
		)
		clock.mockReturnValue(160000)
		expect(await acknowledgement(alice.mutation(ref('native'), input))).not.toHaveProperty('result')
	} finally {
		clock.mockRestore()
	}
})
test('an rc.23 row with a bound result payload is never replayed and is rewritten on the next write', async () => {
	// rc.23 stored `result` as a Convex value; the current declaration rejects that row, so this
	// models a deployment running without schema validation (or a row read before migration).
	const { db, alice } = backend(false, false)
	const input = { value: 'legacy private', _sync: envelope }
	await alice.mutation(ref('native'), input)
	await db.run(async (ctx) => {
		const row = (await ctx.db.query('sync_engine').collect())[0]
		const { resultJson: _json, ...binding } = row.results![0]
		// SAFETY: this backend runs without schema validation to hold the rc.23 entry shape.
		await ctx.db.patch(row._id, {
			results: [{ ...binding, result: 'legacy private' } as never, { seq: 0, result: 3 } as never],
		})
	})
	expect(await acknowledgement(alice.mutation(ref('native'), input))).not.toHaveProperty('result')
	await alice.mutation(ref('native'), { value: 'new', _sync: { ...envelope, seq: 2 } })
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows[0].results?.slice(0, 2)).toEqual([{ seq: 1 }, { seq: 0 }])
	expect(rows[0].results?.[2]).toMatchObject({ seq: 2, resultJson: '"new"' })
	expect(rows[0].lastSeq).toBe(2)
})
for (const kit of [false, true])
	test(`kit schema ${kit}: the declaration rejects an rc.23 result payload`, async () => {
		const { db } = backend(kit)
		await expect(
			// SAFETY: the rc.23 entry shape is the invalid input this test submits.
			db.run((ctx) =>
				ctx.db.insert('sync_engine', {
					subject: 'alice',
					clientId: 'device',
					lastSeq: 1,
					updatedAt: 0,
					results: [{ seq: 1, result: 'legacy private' } as never],
				}),
			),
		).rejects.toThrow(/result/)
	})
test('the documented rc.23 upgrade step strips retained results and keeps the high-water mark', async () => {
	const { db, alice } = backend(false, false)
	for (const clientId of ['a', 'b', 'c'])
		// SAFETY: this backend runs without schema validation to hold the rc.23 entry shape.
		await db.run((ctx) =>
			ctx.db.insert('sync_engine', {
				subject: 'alice',
				clientId,
				lastSeq: 4,
				updatedAt: 0,
				results: [{ seq: 4, result: { private: true } } as never],
			}),
		)
	const strip = () =>
		db.run(async (ctx) => {
			// The loop body from skills/cvx-kit/references/sync.md, "Upgrading from 2.0.0-rc.23".
			const rows = await ctx.db
				.query('sync_engine')
				.filter((q) => q.neq(q.field('results'), undefined))
				.take(2)
			for (const row of rows) await ctx.db.patch(row._id, { results: undefined })
			return rows.length
		})
	expect([await strip(), await strip(), await strip()]).toEqual([2, 1, 0])
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows.map((row) => [row.lastSeq, Object.hasOwn(row, 'results')])).toEqual([
		[4, false],
		[4, false],
		[4, false],
	])
	await acknowledgement(
		alice.mutation(ref('native'), { value: 1, _sync: { clientId: 'a', seq: 4 } }),
	)
})
test('a corrupt stored result is treated as no result kept', async () => {
	const { db, alice } = backend()
	const input = { value: 'private', _sync: envelope }
	await alice.mutation(ref('native'), input)
	await db.run(async (ctx) => {
		const row = (await ctx.db.query('sync_engine').collect())[0]
		await ctx.db.patch(row._id, { results: [{ ...row.results![0], resultJson: '{' }] })
	})
	expect(await acknowledgement(alice.mutation(ref('native'), input))).not.toHaveProperty('result')
})
test('every value kind a mutation can return replays exactly', async () => {
	const { db, alice } = backend()
	const id = await db.run((ctx) => ctx.db.insert('writes', { value: 'target' }))
	const values: Value[] = [
		null,
		0,
		-0,
		1.5,
		NaN,
		Infinity,
		-Infinity,
		Number.MAX_SAFE_INTEGER,
		0n,
		-(2n ** 63n),
		2n ** 63n - 1n,
		true,
		'',
		'text with "quotes" and \u2028 😀',
		id,
		new Uint8Array([]).buffer,
		new Uint8Array([0, 1, 254, 255]).buffer,
		[],
		{},
		{ nested: { list: [1n, null, [false, { id }]], bytes: new Uint8Array([9]).buffer } },
		[{ _private: 'underscore key', 'spaced key': 1 }, -0, 3n],
	]
	let seq = 0
	for (const value of values) {
		seq++
		const input = { value, _sync: { ...envelope, seq } }
		await alice.mutation(ref('native'), input)
		const ack = await acknowledgement(alice.mutation(ref('native'), input))
		expect(Object.hasOwn(ack, 'result')).toBe(true)
		expect(ack.result).toEqual(value)
		expect(Object.is(ack.result, -0)).toBe(Object.is(value, -0))
		if (value instanceof ArrayBuffer) expect(ack.result).toBeInstanceOf(ArrayBuffer)
	}
})

test('canonical arguments ignore key order and preserve Convex int64 and bytes', async () => {
	const { alice } = backend()
	const value = { z: { b: 7n, a: new Uint8Array([1, 255]).buffer }, a: [NaN, -0, Infinity] }
	await alice.mutation(ref('native'), { value, _sync: envelope })
	const reordered = { a: [NaN, -0, Infinity], z: { a: new Uint8Array([1, 255]).buffer, b: 7n } }
	expect(
		await acknowledgement(alice.mutation(ref('native'), { value: reordered, _sync: envelope })),
	).toHaveProperty('result', value)
	expect(
		await acknowledgement(
			alice.mutation(ref('native'), {
				value: { ...reordered, z: { ...reordered.z, b: 8n } },
				_sync: envelope,
			}),
		),
	).not.toHaveProperty('result')
	expect(
		await acknowledgement(
			alice.mutation(ref('native'), {
				value: { ...reordered, z: { ...reordered.z, a: new Uint8Array([2, 255]).buffer } },
				_sync: envelope,
			}),
		),
	).not.toHaveProperty('result')
})
for (const name of ['noArgs', 'noMeta', 'unknownMeta', 'directOff', 'bridgeOff', 'bridgeNoArgs'])
	test(`${name}: failclosed retention preserves deduplication`, async () => {
		const { db, alice } = backend()
		const input = { value: 'private', _sync: envelope }
		await alice.mutation(ref(name), input)
		expect(await acknowledgement(alice.mutation(ref(name), input))).not.toHaveProperty('result')
		expect(await db.run((ctx) => ctx.db.query('writes').collect())).toHaveLength(1)
		expect((await db.run((ctx) => ctx.db.query('sync_engine').collect()))[0].results).toEqual([
			{ seq: 1 },
		])
	})
test('optout refuses payload retained while enabled', async () => {
	const { alice } = backend()
	const input = { value: 'private', _sync: envelope }
	try {
		retain = true
		await alice.mutation(ref('controlled'), input)
		retain = false
		expect(await acknowledgement(alice.mutation(ref('controlled'), input))).not.toHaveProperty(
			'result',
		)
	} finally {
		retain = true
	}
})
test('revoked handler permission permits identical retry only inside the fixed result window', async () => {
	const clock = vi.spyOn(Date, 'now').mockReturnValue(100000)
	try {
		const { alice } = backend()
		const input = { value: 'private', _sync: envelope }
		permission = true
		await alice.mutation(ref('controlled'), input)
		permission = false
		clock.mockReturnValue(159999)
		expect(await acknowledgement(alice.mutation(ref('controlled'), input))).toHaveProperty(
			'result',
			'private',
		)
		clock.mockReturnValue(160000)
		expect(await acknowledgement(alice.mutation(ref('controlled'), input))).not.toHaveProperty(
			'result',
		)
		await expect(
			alice.mutation(ref('controlled'), { ...input, _sync: { ...envelope, seq: 2 } }),
		).rejects.toThrow('permission revoked')
	} finally {
		permission = true
		clock.mockRestore()
	}
})
test('expired payloads are pruned only on the next successful write', async () => {
	const clock = vi.spyOn(Date, 'now').mockReturnValue(100000)
	try {
		const { db, alice } = backend()
		await alice.mutation(ref('native'), { value: 'private', _sync: envelope })
		clock.mockReturnValue(160000)
		await acknowledgement(alice.mutation(ref('native'), { value: 'private', _sync: envelope }))
		expect(
			(await db.run((ctx) => ctx.db.query('sync_engine').collect()))[0].results?.[0],
		).toHaveProperty('resultJson', '"private"')
		await alice.mutation(ref('native'), { value: 'fresh', _sync: { ...envelope, seq: 2 } })
		const row = (await db.run((ctx) => ctx.db.query('sync_engine').collect()))[0]
		expect(row.results?.[0]).toEqual({ seq: 1 })
		expect(row.results?.[1]).toHaveProperty('resultJson', '"fresh"')
		expect(row.lastSeq).toBe(2)
	} finally {
		clock.mockRestore()
	}
})
test('metadata failures other than unsupported syscall abort without ledger or business writes', async () => {
	const { db, alice } = backend()
	await expect(
		alice.mutation(ref('brokenMeta'), { value: 'private', _sync: envelope }),
	).rejects.toThrow('database unavailable')
	expect(await db.run((ctx) => ctx.db.query('writes').collect())).toEqual([])
	expect(await db.run((ctx) => ctx.db.query('sync_engine').collect())).toEqual([])
})

for (const name of ['consumed', 'consumedEffect'])
	test(`${name}: nested normalization preserves the original wire argument binding`, async () => {
		const { alice } = backend()
		const input = { value: 'private', token: { code: 'one ' }, _sync: envelope }
		await alice.mutation(ref(name), input)
		expect(await acknowledgement(alice.mutation(ref(name), input))).toHaveProperty(
			'result',
			'private',
		)
		expect(
			await acknowledgement(alice.mutation(ref(name), { ...input, token: { code: 'one' } })),
		).not.toHaveProperty('result')
	})
