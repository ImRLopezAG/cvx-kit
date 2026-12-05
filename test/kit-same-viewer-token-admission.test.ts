// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import type { JSONValue } from 'convex/values'
import { createKit, memoryAdapter } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('sameToken:rows')
const mutation = makeFunctionReference<'mutation', { name: string }, null>('sameToken:write')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 10; i++) await tick()
}
const encodeText = (text: string) => Buffer.from(text).toString('base64url')
const encode = (value: JSONValue) => encodeText(JSON.stringify(value))
const header = encode({ alg: 'RS256', typ: 'JWT' })
const viewer = {
	iss: 'https://issuer.test',
	sub: 'user-A',
	aud: ['convex', 'api'],
	org_id: 'org_1',
	org_role: 'admin',
	sid: 'sess_1',
	meta: { plan: { tier: 'pro', seats: 3 } },
}
/** Unsigned JWT shape; the server, not the kit, verifies signatures. */
const jwt = (
	claims: { [K in keyof typeof viewer | 'fva' | 'auth_time' | OidcBinding]?: JSONValue },
	iat: number,
) => `${header}.${encode({ ...viewer, ...claims, iat, exp: iat + 3600 })}.sig${iat}`
type OidcBinding = 'at_hash' | 'c_hash' | 'nonce'
const { sid: _sid, ...withoutSid } = viewer
/** A token whose payload is this exact text, so its literals reach the kit as written. */
const raw = (payload: string) => `${header}.${encodeText(payload)}.sig`
const rawViewer = (claims: string) =>
	raw(`{"iss":"https://issuer.test","sub":"user-A",${claims},"iat":1000,"exp":4600}`)
type Observed = { status: 'pending' | 'resolved' | 'rejected'; code?: string }
function observe(promise: Promise<unknown>) {
	const state: Observed = { status: 'pending' }
	void promise.then(
		() => {
			state.status = 'resolved'
		},
		(error: { code?: string }) => {
			state.status = 'rejected'
			state.code = error.code
		},
	)
	return state
}
const viewerA = jwt({}, 1000)
// Same viewer, different string: an app's second setAuth or the SDK's forced refresh.
const replacements = {
	'same token string': viewerA,
	'refreshed token for the same subject': jwt({}, 2000),
	// Only the refresh claims change; key order differs too.
	'refresh that changes only iat, exp, nbf and jti': `${header}.${encode(
		Object.fromEntries(
			Object.entries({ ...viewer, iat: 3000, exp: 6600, nbf: 2990, jti: 'refresh-2' }).reverse(),
		),
	)}.sig3000`,
	// An OIDC ID token refresh also changes its bindings to the new access token, code and request.
	'refresh that also changes at_hash, c_hash and nonce': jwt(
		{ at_hash: 'access-2', c_hash: 'code-2', nonce: 'request-2' },
		4000,
	),
} as const
// Each differs from viewerA in something other than iat, exp, nbf, jti, at_hash, c_hash or nonce.
const strangers = {
	'different subject': jwt({ sub: 'user-B' }, 2000),
	'opaque different token': 'opaque-token-B',
	'different org_id (organisation switch)': jwt({ org_id: 'org_2' }, 2000),
	// Restored in review: a mutant that treats org_role as a refresh claim survives without this row.
	'different org_role': jwt({ org_role: 'member' }, 2000),
	'different sid (new session)': jwt({ sid: 'sess_2' }, 2000),
	'claim added': jwt({ fva: [0, -1] }, 2000),
	'auth_time added (a new sign-in)': jwt({ auth_time: 1990 }, 2000),
	'claim removed': `${header}.${encode({ ...withoutSid, iat: 2000, exp: 5600 })}.sig2000`,
	'nested claim changed': jwt({ meta: { plan: { tier: 'free', seats: 3 } } }, 2000),
	'array aud in another order': jwt({ aud: ['api', 'convex'] }, 2000),
	// JSON.parse keeps the last key, which names user-A; the payload is not compared at all.
	'repeated sub key': `${header}.${encodeText(
		`{"sub":"user-B",${JSON.stringify({ ...viewer, iat: 2000, exp: 5600 }).slice(1)}`,
	)}.sig2000`,
} as const
// The server sees literals that parsed JSON would merge, so each pair is a new viewer too.
const ambiguousPairs = {
	'org_id above 2^53 that rounds to the same double': [
		rawViewer('"org_id":9007199254740993'),
		rawViewer('"org_id":9007199254740992'),
	],
	// Restored in review: an unsafe-integer-only check passes 2^53+1 but lets Infinity alias null.
	'org_id 1e400 (Infinity) and null': [rawViewer('"org_id":1e400'), rawViewer('"org_id":null')],
	'sub as raw UTF-8 and as the escaped Latin-1 spelling of its bytes': [
		raw('{"iss":"https://issuer.test","sub":"é","iat":1000,"exp":4600}'),
		raw('{"iss":"https://issuer.test","sub":"\\u00c3\\u00a9","iat":2000,"exp":5600}'),
	],
} as const
const strangerPairs = {
	...Object.fromEntries(Object.entries(strangers).map(([name, other]) => [name, [viewerA, other]])),
	...ambiguousPairs,
} satisfies Record<string, readonly [string, string]>

function tab(
	sdk: 'simple' | 'react',
	shared: {
		adapter: ReturnType<typeof memoryAdapter>
		channel?: ReturnType<typeof createMemoryInvalidationChannel>
	},
	hold?: { held: Promise<void>; holding: () => void },
) {
	const net = nativeClient(sdk)
	let confirmedCalls = 0
	const kit = createKit({
		client: net.client,
		adapter: shared.adapter,
		channel: shared.channel,
		scope: 'A',
		beforeScope: async (_, state) => {
			if (state.confirmed && hold && ++confirmedCalls === 1) {
				hold.holding()
				await hold.held
			}
		},
	})
	const rows = kit.collection({ id: 'rows', query, mutations: { rename: { mutation } } })
	const answer = () =>
		net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one', name: 'server' }])
	return { net, kit, rows, answer }
}
function holder() {
	let release!: () => void,
		holding = false
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	return {
		held,
		release,
		holding: () => {
			holding = true
		},
		get isHolding() {
			return holding
		},
	}
}
async function confirm(t: ReturnType<typeof tab>, token: string) {
	void t.rows.preload().catch(() => {})
	await settle()
	t.net.open()
	t.net.client.setAuth(
		async () => token,
		() => {},
	)
	await settle()
	t.answer()
}

// One test per claim rule. The SDK matrix is split across shapes: both SDKs share setAuth.
{
	const sdk = 'simple'
	for (const [name, second] of Object.entries(replacements)) {
		test(`${sdk}: held beforeScope write after a second setAuth with the ${name} is stored and sent once after confirmation`, async () => {
			const adapter = memoryAdapter(),
				hold = holder()
			const t = tab(sdk, { adapter }, hold)
			try {
				await confirm(t, viewerA)
				await expect.poll(() => hold.isHolding).toBe(true)
				expect(t.rows.utils.getWriteState().pauseReason).toBe('preparing')
				t.net.client.setAuth(
					async () => second,
					() => {},
				)
				await settle()
				const reply = t.rows.mutations.rename({ name: 'held' })
				const stored = observe(reply.stored),
					result = observe(reply)
				await settle()
				expect(stored).toEqual({ status: 'pending' })
				expect(result.status).toBe('pending')
				expect(t.net.mutations()).toHaveLength(0)
				hold.release()
				await expect.poll(() => stored.status).toBe('resolved')
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(1)
				await settle()
				// Never sent before the server confirms the re-applied token.
				expect(t.net.mutations()).toHaveLength(0)
				t.answer()
				await expect.poll(() => t.net.mutations().length).toBe(1)
				t.net.resolveMutation()
				t.answer()
				await expect.poll(() => result.status).toBe('resolved')
				expect(t.net.mutations()).toHaveLength(1)
			} finally {
				hold.release()
				await t.kit.close().catch(() => {})
				await t.net.client.close()
			}
		})
	}
	{
		const sdk = 'react',
			name = 'refreshed token for the same subject',
			second = replacements[name]
		test(`${sdk}: write while preparing and re-confirming after a reconnect with the ${name} is stored and sent once`, async () => {
			const adapter = memoryAdapter(),
				hold = holder()
			const t = tab(sdk, { adapter }, hold)
			try {
				await confirm(t, viewerA)
				await expect.poll(() => hold.isHolding).toBe(true)
				t.net.disconnect()
				await t.net.reconnect()
				await settle()
				t.net.client.setAuth(
					async () => second,
					() => {},
				)
				await settle()
				expect(t.rows.utils.getWriteState().pauseReason).toBe('preparing')
				const reply = t.rows.mutations.rename({ name: 'reconnect' })
				const stored = observe(reply.stored),
					result = observe(reply)
				await settle()
				expect(stored.status).toBe('pending')
				hold.release()
				await expect.poll(() => stored.status).toBe('resolved')
				await settle()
				expect(t.net.mutations()).toHaveLength(0)
				t.answer()
				await expect.poll(() => t.net.mutations().length).toBe(1)
				t.net.resolveMutation()
				t.answer()
				await expect.poll(() => result.status).toBe('resolved')
				expect(t.net.mutations()).toHaveLength(1)
			} finally {
				hold.release()
				await t.kit.close().catch(() => {})
				await t.net.client.close()
			}
		})
	}
	{
		const name = 'refreshed token for the same subject',
			second = replacements[name]
		test(`${sdk}: three tabs after a socket drop re-apply the ${name}; each write is stored and applied once`, async () => {
			const adapter = memoryAdapter(),
				channel = createMemoryInvalidationChannel()
			const tabs = [0, 1, 2].map(() => tab(sdk, { adapter, channel }))
			try {
				for (const t of tabs) await confirm(t, viewerA)
				for (const t of tabs)
					await expect.poll(() => t.rows.utils.getWriteState().canDeliver).toBe(true)
				for (const t of tabs) t.net.disconnect()
				for (const t of tabs) await t.net.reconnect()
				await settle()
				for (const t of tabs)
					t.net.client.setAuth(
						async () => second,
						() => {},
					)
				await settle()
				const replies = tabs.map((t, i) => {
					expect(t.rows.utils.getWriteState().pauseReason).toBe('confirming')
					return t.rows.mutations.rename({ name: `tab-${i}` })
				})
				const stored = replies.map((reply) => observe(reply.stored)),
					results = replies.map((reply) => observe(reply))
				await expect.poll(() => stored.map((s) => s.status)).toEqual(Array(3).fill('resolved'))
				await settle()
				expect(tabs.flatMap((t) => t.net.mutations())).toHaveLength(0)
				for (const t of tabs) t.answer()
				const sent = () =>
					tabs.flatMap((t) =>
						// SAFETY: every mutation in this file carries the declared { name } args.
						t.net
							.mutations()
							.map((m) => (m as typeof m & { args: { name: string }[] }).args[0]!.name),
					)
				// FIFO delivery: answer each send before the next one is handed to the SDK.
				const answered = tabs.map(() => new Set<number | undefined>())
				for (let count = 1; count <= 3; count++) {
					await expect.poll(() => sent().length, { timeout: 2000 }).toBe(count)
					tabs.forEach((t, i) => {
						for (const m of t.net.mutations()) {
							if (answered[i]!.has(m.requestId)) continue
							answered[i]!.add(m.requestId)
							t.net.resolveMutation(m.requestId)
						}
					})
					for (const t of tabs) t.answer()
				}
				expect(sent().sort()).toEqual(['tab-0', 'tab-1', 'tab-2'])
				await expect
					.poll(() => results.map((r) => r.status), { timeout: 2000 })
					.toEqual(Array(3).fill('resolved'))
				expect(sent()).toHaveLength(3)
			} finally {
				for (const t of tabs) {
					await t.kit.close().catch(() => {})
					await t.net.client.close()
				}
			}
		})
	}

	for (const [name, [first, other]] of Object.entries(strangerPairs)) {
		test(`${sdk}: held beforeScope write after a setAuth with a ${name} is rejected and never stored or sent`, async () => {
			const adapter = memoryAdapter(),
				hold = holder()
			const t = tab(sdk, { adapter }, hold)
			try {
				await confirm(t, first)
				await expect.poll(() => hold.isHolding).toBe(true)
				t.net.client.setAuth(
					async () => other,
					() => {},
				)
				await settle()
				const reply = t.rows.mutations.rename({ name: 'must-not-send' })
				const stored = observe(reply.stored),
					result = observe(reply)
				await expect.poll(() => stored.status).toBe('rejected')
				expect(stored.code).toBe('VIEWER_UNCONFIRMED')
				await expect.poll(() => result.status).toBe('rejected')
				hold.release()
				// The server confirming the other viewer does not admit or deliver the write.
				t.answer()
				await settle()
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(t.net.mutations()).toHaveLength(0)
			} finally {
				hold.release()
				await t.kit.close().catch(() => {})
				await t.net.client.close()
			}
		})
	}
	{
		const name = 'different subject',
			other = strangers[name]
		test(`${sdk}: a same-viewer write held before a later ${name} is rejected before storing`, async () => {
			const adapter = memoryAdapter(),
				hold = holder()
			const t = tab(sdk, { adapter }, hold)
			try {
				await confirm(t, viewerA)
				await expect.poll(() => hold.isHolding).toBe(true)
				t.net.client.setAuth(
					async () => replacements['refreshed token for the same subject'],
					() => {},
				)
				await settle()
				const reply = t.rows.mutations.rename({ name: 'held-then-replaced' })
				const stored = observe(reply.stored)
				await settle()
				expect(stored.status).toBe('pending')
				t.net.client.setAuth(
					async () => other,
					() => {},
				)
				await settle()
				hold.release()
				await expect.poll(() => stored.status).toBe('rejected')
				expect(stored.code).toBe('VIEWER_UNCONFIRMED')
				t.answer()
				await settle()
				expect(await adapter.outbox!('A', (state) => state.entries.length)).toBe(0)
				expect(t.net.mutations()).toHaveLength(0)
			} finally {
				hold.release()
				await t.kit.close().catch(() => {})
				await t.net.client.close()
			}
		})
	}
}
