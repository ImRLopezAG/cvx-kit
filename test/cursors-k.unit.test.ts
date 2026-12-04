/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-unknown-returns -- Negative fixtures deliberately build cyclic and unsupported values. */
// The scoped cursor codec on `k` schemas (U23): the `k` twin of the scoped-codec parts of
// querying-cursors.test.ts, which keep running through the v1 engine facade and bridge until U14.
// v1 rebuilt the Zod graph to contain async callbacks; a `k` parse is synchronous, so only a
// transform's promise result has to be contained.
import { expect, it } from 'vite-plus/test'
import { k, type KType } from '../src/k'
import {
	createCursorCodec,
	createScopedCursorCodec,
	CursorError,
	type ScopedCursorOptions,
} from '../src/querying/cursors'
const key = () => new Uint8Array(64).fill(31)
const config = () => ({ version: '1', currentKeyId: 'current', keys: { current: key() } })
const scope = {
	mode: 'authenticated',
	principal: 'user-id',
	organization: 'org',
	tenant: 'tenant-id',
	role: 'member',
	policyVersion: '1',
} as const
function codec<S extends KType>(
	schema: S,
	options: Partial<ScopedCursorOptions<S>> = {},
	transport = createCursorCodec(config()),
) {
	return createScopedCursorCodec(transport.custom, scope, {
		domain: 'native',
		bind: null,
		schema,
		...options,
	})
}
const invalid = async (run: () => unknown) => {
	await expect(async () => {
		await Promise.resolve(run())
	}).rejects.toThrow(CursorError)
	await expect(async () => {
		await Promise.resolve(run())
	}).rejects.toThrow('Invalid cursor')
}
it('roundtrips a k payload deterministically and binds domain, bind and scope', async () => {
	const schema = k.object({ native: k.string().nullable(), seen: k.int64() })
	const bound = codec(schema, { domain: 'native-v1', bind: { filters: { status: 'open' } } })
	const token = await bound.seal({ native: 'private-native-position', seen: 9n })
	expect(await bound.open(token)).toEqual({ native: 'private-native-position', seen: 9n })
	expect(token).not.toContain('private-native-position')
	expect(await bound.seal({ native: 'private-native-position', seen: 9n })).toBe(token)
	await invalid(
		async () =>
			await codec(schema, { domain: 'other', bind: { filters: { status: 'open' } } }).open(token),
	)
	await invalid(
		async () => await codec(schema, { domain: 'native-v1', bind: { sort: 'desc' } }).open(token),
	)
	const other = createScopedCursorCodec(
		createCursorCodec(config()).custom,
		{ ...scope, principal: 'other' },
		{ domain: 'native-v1', bind: { filters: { status: 'open' } }, schema },
	)
	await invalid(async () => await other.open(token))
})
it('validates bounded Convex input and synchronous schema output on both seal and open', async () => {
	const any = codec(k.any())
	const good = { native: null, seen: 42n, bytes: new Uint8Array([1, 2]).buffer, n: NaN }
	expect(await any.open(await any.seal(good))).toEqual(good)
	let reads = 0
	const getter = Object.defineProperty({}, 'secret', {
		enumerable: true,
		get() {
			reads++
			return 'sensitive'
		},
	})
	const cycle: Record<string, unknown> = {}
	cycle.self = cycle
	for (const value of [getter, cycle, new Date(), 1n << 64n, Array(513).fill(null)]) {
		await invalid(async () => await any.seal(value))
		// SAFETY: invalid binding values deliberately exercise the JS runtime boundary.
		await invalid(() => codec(k.any(), { bind: value as never }))
	}
	expect(reads).toBe(0)
	const token = await any.seal({ seen: 'secret schema failure' })
	const strict = codec(k.object({ seen: k.int64() }))
	await invalid(async () => await strict.open(token))
	// SAFETY: malformed JS callers deliberately bypass the schema's static input type.
	await invalid(async () => await strict.seal({ seen: 'secret schema failure' } as never))
	for (const schema of [
		k.any().transform(() => {
			throw new Error('secret validation detail')
		}),
		k.any().transform(() => new Date()),
		k.any().transform(() => getter),
		k.any().transform(async () => 'async result'),
		k.object({ nested: k.any().transform(async () => 'async result') }),
	]) {
		const bad = codec(schema)
		for (const run of [
			async () => await bad.seal({ nested: 1 }),
			async () => await bad.open(token),
		]) {
			try {
				await run()
				throw new Error('unexpected acceptance')
			} catch (error) {
				expect(error).toBeInstanceOf(CursorError)
				expect(error).toMatchObject({ message: 'Invalid cursor', code: 'invalid-cursor' })
				expect(JSON.stringify(error)).not.toMatch(/secret|validation detail/)
			}
		}
	}
	expect(reads).toBe(0)
})
it('roundtrips synchronous transforms and checks with distinct input and output types', async () => {
	let checks = 0
	const transformed = codec(k.string().transform((value) => value.length))
	expect(await transformed.open(await transformed.seal('native'))).toBe(6)
	const checked = codec(
		k.object({ native: k.string() }).refine((value) => {
			checks++
			return value.native.length > 0
		}),
	)
	const token = await checked.seal({ native: 'ok' })
	expect(await checked.open(token)).toEqual({ native: 'ok' })
	expect(checks).toBe(2)
	await invalid(async () => await checked.seal({ native: '' }))
})
it('rotates keys and rejects removed, malformed, oversized and tampered tokens', async () => {
	const old = codec(k.string())
	const oldToken = await old.seal('native')
	const rotatedConfig = {
		...config(),
		currentKeyId: 'new',
		keys: { current: key(), new: new Uint8Array(64).fill(12) },
	}
	const rotated = codec(k.string(), {}, createCursorCodec(rotatedConfig))
	expect(await rotated.open(oldToken)).toBe('native')
	expect(await rotated.open(await rotated.seal('new-native'))).toBe('new-native')
	const removed = codec(
		k.string(),
		{},
		createCursorCodec({ ...rotatedConfig, keys: { new: rotatedConfig.keys.new } }),
	)
	await invalid(async () => await removed.open(oldToken))
	for (const token of [
		'',
		'garbage',
		'cc.1.unknown.00',
		oldToken + '00',
		oldToken.slice(0, -2) + (oldToken.endsWith('00') ? '01' : '00'),
		oldToken.replace(/^cc\./, 'pc.'),
		'x'.repeat(100000),
	])
		await invalid(async () => await rotated.open(token))
	await invalid(async () => await old.seal('x'.repeat(9000)))
})
