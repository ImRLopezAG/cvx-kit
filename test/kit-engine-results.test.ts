// @vitest-environment node
import { expect, test } from 'vite-plus/test'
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
	handler: (ctx, input) => applySyncEngine(ctx, input._sync, () => handler(ctx, input)),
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
function backend(kit = false) {
	const db = convexTest(
		defineSchema({
			sync_engine: kit ? syncEngineKTable().table : syncEngineTable(),
			writes: defineTable({ value: v.any() }),
		}),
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
			const ack = await acknowledgement(
				alice.mutation(ref(name), { value: 'different', _sync: envelope }),
			)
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
				alice.mutation(ref('native'), { value: 'ignored', _sync: { ...envelope, seq } }),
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
			alice.mutation(ref('native'), { value: 'ignored', _sync: { ...envelope, seq } }),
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
			alice.mutation(ref('native'), { value: '', _sync: { ...envelope, seq } }),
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
		(await acknowledgement(alice.mutation(ref('native'), { value: 'ignored', _sync: envelope })))
			.result,
	).toBe('alice private')
	expect(
		(await acknowledgement(bob.mutation(ref('native'), { value: 'ignored', _sync: envelope })))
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
		(await acknowledgement(alice.mutation(ref('native'), { value: '', _sync: envelope }))).result,
	).toBe('committed')
	const rows = await db.run((ctx) => ctx.db.query('sync_engine').collect())
	expect(rows[0].lastSeq).toBe(1)
	expect(await db.run((ctx) => ctx.db.query('writes').collect())).toHaveLength(1)
})
