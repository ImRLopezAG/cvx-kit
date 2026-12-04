import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

const secret = 'ab'.repeat(32)
const current = 'cd'.repeat(32)
const previous = 'ef'.repeat(64)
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

// The warning is once per process, so each test loads a fresh module instance.
async function load() {
	vi.resetModules()
	return import('../src/querying/cursors')
}
function env(values: { keys?: string; currentKeyId?: string; secret?: string }) {
	vi.stubEnv('CVX_QUERY_CURSOR_KEYS_JSON', values.keys)
	vi.stubEnv('CVX_QUERY_CURSOR_CURRENT_KEY_ID', values.currentKeyId)
	vi.stubEnv('CVX_QUERY_CURSOR_SECRET', values.secret)
}
let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	vi.unstubAllEnvs()
	warn.mockRestore()
})

it('warns once across many codec creations when the pair and the single secret are both set', async () => {
	env({ keys: JSON.stringify({ next: current, old: previous }), currentKeyId: 'next', secret })
	const { createEnvironmentCursorCodec } = await load()
	for (let i = 0; i < 5; i++) createEnvironmentCursorCodec()
	expect(warn).toHaveBeenCalledTimes(1)
	const message = String(warn.mock.calls[0]![0])
	expect(warn.mock.calls[0]).toHaveLength(1)
	expect(message).toContain('CVX_QUERY_CURSOR_SECRET is ignored')
	expect(message).toContain('delete both pair variables')
	expect(message).toContain('delete CVX_QUERY_CURSOR_SECRET')
	// No key material in any form: not the values, a prefix, a suffix or a length.
	for (const value of [secret, current, previous]) {
		expect(message).not.toContain(value.slice(0, 8))
		expect(message).not.toContain(value.slice(-8))
		expect(message).not.toContain(String(value.length))
	}
	expect(message).not.toMatch(/[0-9a-f]{8,}/i)
	expect(message).not.toMatch(/\b(?:32|64|128)\b/)
})

it('still uses the pair when the single secret is also set', async () => {
	env({ keys: JSON.stringify({ next: current }), currentKeyId: 'next', secret })
	const { createEnvironmentCursorCodec, createCursorCodec } = await load()
	const token = await createEnvironmentCursorCodec().seal('native', binding())
	expect(token).toMatch(/^pc\.2\.next\./)
	const pairOnly = createCursorCodec({
		version: '1',
		currentKeyId: 'next',
		keys: { next: Uint8Array.from(current.match(/../g)!, (byte) => parseInt(byte, 16)) },
	})
	expect(await pairOnly.open(token, binding())).toBe('native')
})

it('warns even when the single secret equals the current pair key', async () => {
	env({ keys: JSON.stringify({ default: secret }), currentKeyId: 'default', secret })
	const { createEnvironmentCursorCodec } = await load()
	createEnvironmentCursorCodec()
	expect(warn).toHaveBeenCalledTimes(1)
})

it('does not warn with only the single secret', async () => {
	env({ secret })
	const { createEnvironmentCursorCodec } = await load()
	createEnvironmentCursorCodec()
	createEnvironmentCursorCodec()
	expect(warn).not.toHaveBeenCalled()
})

it('does not warn with only the pair', async () => {
	env({ keys: JSON.stringify({ next: current }), currentKeyId: 'next' })
	const { createEnvironmentCursorCodec } = await load()
	createEnvironmentCursorCodec()
	expect(warn).not.toHaveBeenCalled()
})

it.each([
	['a partial pair', { currentKeyId: 'next', secret }],
	['a malformed pair', { keys: 'malformed', currentKeyId: 'next', secret }],
	[
		'a missing current key',
		{ keys: JSON.stringify({ old: previous }), currentKeyId: 'next', secret },
	],
	[
		'a short pair key',
		{ keys: JSON.stringify({ next: 'ab'.repeat(16) }), currentKeyId: 'next', secret },
	],
	['a malformed single secret', { secret: 'z'.repeat(64) }],
	['no configuration', {}],
])('keeps the configuration error for %s and does not warn', async (_, values) => {
	env(values)
	const { createEnvironmentCursorCodec, CursorConfigurationError } = await load()
	expect(() => createEnvironmentCursorCodec()).toThrow(CursorConfigurationError)
	expect(() => createEnvironmentCursorCodec()).toThrow('Invalid cursor server configuration')
	expect(warn).not.toHaveBeenCalled()
})
