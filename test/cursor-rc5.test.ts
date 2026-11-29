import { afterEach, expect, it, vi } from 'vite-plus/test'
import {
	createCursorCodec,
	createEnvironmentCursorCodec,
	prepareCursorBinding,
	CursorConfigurationError,
	CursorError,
} from '../src/querying/cursors'
import { harness, managed, observed } from './fixture-querying/scalar'

const binding = () => ({
	table: 'tasks',
	order: 'asc' as const,
	clientFilters: {},
	serverFilters: {},
	relationPath: [],
	principal: 'actor',
	tenant: 'tenant',
	policyVersion: 'p',
	engineVersion: 'e',
	registryVersion: 'r',
})
const config = () => ({
	version: '1',
	currentKeyId: 'test',
	keys: { test: new Uint8Array(64).fill(7) },
})
afterEach(() => vi.unstubAllEnvs())
it('single hex secret configures deterministic native format and rotation config takes precedence', async () => {
	vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', undefined)
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', undefined)
	vi.stubEnv('CVX_QUERY_CURSOR_SECRET', 'ab'.repeat(32))
	const codec = createEnvironmentCursorCodec()
	const pending = codec.seal('native', binding())
	expect(pending).toBeInstanceOf(Promise)
	const token = await pending
	expect(token).toMatch(/^pc\.2\.default\.[0-9a-f]+$/)
	expect(await codec.open(token, binding())).toBe('native')
	expect(await codec.seal('native', binding())).toBe(token)
	vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', JSON.stringify({ test: '07'.repeat(64) }))
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', 'test')
	expect(await createEnvironmentCursorCodec().seal('native', binding())).toBe(
		await createCursorCodec(config()).seal('native', binding()),
	)
})
it.each(['', 'a'.repeat(63), 'z'.repeat(64), 'ab'.repeat(33), ' ab'.repeat(32)])(
	'rejects weak or malformed secret case %# without exposing it',
	(secret) => {
		vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', undefined)
		vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', undefined)
		vi.stubEnv('CVX_QUERY_CURSOR_SECRET', secret)
		expect(() => createEnvironmentCursorCodec()).toThrow(CursorConfigurationError)
	},
)
it('prepared request binding snapshots shared filters before any seal', async () => {
	const original = { ...binding(), clientFilters: { state: 'open' } }
	const prepared = prepareCursorBinding(original)
	original.clientFilters.state = 'closed'
	const codec = createCursorCodec(config())
	const token = await codec.seal('native', prepared)
	expect(await codec.open(token, { ...binding(), clientFilters: { state: 'open' } })).toBe('native')
	await expect(codec.open(token, original)).rejects.toThrow(CursorError)
})
it('rejects legacy format, tag and ciphertext tamper and framing collisions', async () => {
	const codec = createCursorCodec(config())
	const token = await codec.seal('native', binding())
	expect(token).toMatch(/^pc\.2\./)
	for (const bad of [
		token.replace('pc.2.', 'pc.1.'),
		token.slice(0, -2) + (token.endsWith('00') ? '01' : '00'),
	])
		await expect(codec.open(bad, binding())).rejects.toThrow(CursorError)
	const parts = token.split('.')
	parts[3] = (parts[3]!.startsWith('00') ? '01' : '00') + parts[3]!.slice(2)
	await expect(codec.open(parts.join('.'), binding())).rejects.toThrow(CursorError)
	const one = { ...binding(), principal: 'ab', tenant: 'c' }
	const two = { ...binding(), principal: 'a', tenant: 'bc' }
	await expect(codec.open(await codec.seal('native', one), two)).rejects.toThrow(CursorError)
	await expect(codec.custom.open(token.replace(/^pc/, 'cc'), binding())).rejects.toThrow(
		CursorError,
	)
})
it('finished child sentinel fails before reads in both navigation slots and at the root', async () => {
	const f = harness()
	await f.t.run(async ({ db }) => {
		const o = observed(db)
		for (const slots of [{ cursor: '' }, { cursor: null, endCursor: '' }])
			await expect(
				f.querying(managed(o.raw)).tasks.paginate({ numItems: 1, ...slots }),
			).rejects.toThrow(CursorError)
		expect(o.counts).toEqual({ next: 0, returned: 0, ranges: 0, gets: 0, closes: 0 })
	})
})

it('shared request bytes survive parent changes and keep parent framing separate', async () => {
	const codec = createCursorCodec(config())
	const original = { ...binding(), clientFilters: { status: 'open' } }
	const common = prepareCursorBinding(original)
	const first = prepareCursorBinding(common, 'ab')
	original.clientFilters.status = 'closed'
	const second = prepareCursorBinding(common, 'a')
	const token = await codec.seal('c', first)
	expect(
		await codec.open(token, { ...binding(), clientFilters: { status: 'open' }, parent: 'ab' }),
	).toBe('c')
	await expect(codec.open(token, second)).rejects.toThrow(CursorError)
	expect(await codec.seal('bc', second)).not.toBe(token)
})
it('partial rotation configuration fails even with a valid single secret', () => {
	vi.stubEnv('CVX_QUERY_CURSOR_SECRET', 'ab'.repeat(32))
	vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', undefined)
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', 'test')
	expect(() => createEnvironmentCursorCodec()).toThrow(CursorConfigurationError)
})
it('a single secret moves into the rotation keys under `default` and its cursors keep opening', async () => {
	vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', undefined)
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', undefined)
	vi.stubEnv('CVX_QUERY_CURSOR_SECRET', 'ab'.repeat(32))
	const token = await createEnvironmentCursorCodec().seal('position', binding())
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', 'next')
	vi.stubEnv(
		'CVX_QUERY_CURSOR_KEYS_JSON',
		JSON.stringify({ default: 'ab'.repeat(32), next: 'cd'.repeat(64) }),
	)
	const rotated = createEnvironmentCursorCodec()
	expect(await rotated.open(token, binding())).toBe('position')
	expect(await rotated.seal('position', binding())).toMatch(/^pc\.2\.next\./)
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', 'default')
	vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', JSON.stringify({ default: 'ab'.repeat(48) }))
	expect(() => createEnvironmentCursorCodec()).toThrow(CursorConfigurationError)
})
