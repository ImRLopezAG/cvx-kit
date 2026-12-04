// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter, type KitClient } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('slow-refresh:rows')
const objectQuery = makeFunctionReference<'query', {}, { _id: string } | null>(
	'slow-refresh:object',
)
const pageQuery = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('slow-refresh:pages')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// These are controlled wire scenarios, not a reproduction of Accord's browser/session setup.
// Refusal recovery runs for every result shape and timing (each failed before the fix); the
// non-refusal guard keeps one row per timing. SDKs alternate: both subscribe differently.
const cases = [
	...(['array', 'object', 'pages'] as const).flatMap((resultKind) =>
		(['fetch-outstanding', 'identity-applied'] as const).map((timing) => ({
			resultKind,
			timing,
			refusal: true,
		})),
	),
	{ resultKind: 'array', timing: 'fetch-outstanding', refusal: false },
	{ resultKind: 'pages', timing: 'identity-applied', refusal: false },
] as const
for (const [index, { resultKind, timing, refusal }] of cases.entries()) {
	const sdk = ((index >> 1) + index) % 2 ? 'react' : 'simple'
	test(`${sdk} ${resultKind}: ${refusal ? 'refusal' : 'non-refusal'} ${timing} recovers after slow forced refresh without reload`, async () => {
		const net = nativeClient(sdk)
		let release!: () => void
		let fetching = false
		let confirmed = false
		let authenticated = false
		const fresh = new Promise<string>((resolve) => {
			release = () => resolve('replacement-A')
		})
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'A',
			beforeScope: (_scope, context) => {
				if (context.confirmed) confirmed = true
			},
		})
		const common = {
			id: 'rows',
			// A host override models an explicitly non-refusal server error;
			// Convex QueryFailed is otherwise a refusal regardless of its code.
			isRefusal: refusal ? undefined : () => false,
		}
		const rows =
			resultKind === 'pages'
				? kit.collection({ ...common, query: pageQuery, pageSize: 2 })
				: resultKind === 'object'
					? kit.collection({ ...common, query: objectQuery })
					: kit.collection({ ...common, query })
		const answer = (_id: string) =>
			resultKind === 'pages'
				? { page: [{ _id }], continueCursor: '', isDone: true }
				: resultKind === 'object'
					? { _id }
					: [{ _id }]
		try {
			void rows.preload().catch(() => {})
			await tick()
			net.open()
			net.client.setAuth(
				async ({ forceRefreshToken }) => {
					if (!forceRefreshToken) return 'cached-A'
					fetching = true
					return fresh
				},
				(value) => {
					authenticated = value
				},
			)
			await tick()
			const id = net.adds().at(-1)!.queryId
			net.transition(id, 'success', answer('initial'))
			await expect.poll(() => fetching && confirmed && authenticated).toBe(true)
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			expect(rows.utils.getState().status).toBe('live')
			expect(rows.toArray.map((row) => row._id)).toEqual(['initial'])
			// Keep the actual token fetch unresolved across many event-loop turns. 10/30 ms
			// still fails without the fix (checked against ba37d627^); 1 s/3 s added no signal.
			await wait(timing === 'fetch-outstanding' ? 10 : 30)
			if (timing === 'identity-applied') {
				release()
				await tick()
				expect(rows.utils.getWriteState().canDeliver).toBe(false)
			}
			net.transition(id, 'failure', [], { code: 'UNAUTHENTICATED' })
			await tick()
			if (refusal) {
				expect.soft(rows.toArray).toEqual([])
				expect.soft(rows.utils.getState().status).toBe('error')
				expect.soft(rows.utils.getState().error).toMatchObject({
					message: expect.stringMatching(/\S/),
					code: 'UNAUTHENTICATED',
				})
			} else {
				expect.soft(rows.toArray.map((row) => row._id)).toEqual(['initial'])
				expect.soft(rows.utils.getState().status).toBe('stale')
			}
			if (timing === 'fetch-outstanding') {
				release()
				await tick()
			}
			// Reuse the same collection, client, subscription and query id.
			net.transition(id, 'success', answer('recovered'))
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['recovered'])
			expect(rows.utils.getState()).toMatchObject({ status: 'live', error: undefined })
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
		} finally {
			release()
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
}
for (const sdk of ['simple'] as const) {
	test(`${sdk}: query failure before preparation finishes exposes message and code`, async () => {
		const net = nativeClient(sdk)
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'A',
			beforeScope: () => gate,
		})
		const rows = kit.collection({ id: 'rows', query })
		try {
			void rows.preload().catch(() => {})
			net.open()
			net.client.setAuth(
				async () => 'token-A',
				() => {},
			)
			await tick()
			net.transition(net.adds().at(-1)!.queryId, 'failure', [], { code: 'UNAUTHENTICATED' })
			await tick()
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState()).toMatchObject({
				status: 'error',
				error: { message: expect.stringMatching(/\S/), code: 'UNAUTHENTICATED' },
			})
		} finally {
			release()
			await kit.close().catch(() => {})
			await net.client.close()
		}
	})
}

// Custom callbacks can receive arbitrary thrown JS values, unlike the wire fixture's ConvexError.
for (const [label, cause] of [
	['Error', new Error('query failed')],
	['frozen Error', Object.freeze(new Error('query failed'))],
	['numeric code', Object.assign(new Error('query failed'), { code: 42 })],
	['object', { message: 'query failed', code: 'QUERY_FAILED' }],
	['string', 'query failed'],
	['undefined', undefined],
] as const)
	test(`custom query failure ${label} exposes readable error message and code`, async () => {
		let receive!: (value: { _id: string }[]) => void
		let fail!: (error: Error) => void
		const client: KitClient = {
			onUpdate(_ref, _args, yes, no) {
				receive = yes
				fail = no!
				return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
			},
		}
		const rows = kitCollection({ id: 'rows', query, client, adapter: memoryAdapter(), scope: 'A' })
		try {
			void rows.preload().catch(() => {})
			await tick()
			receive([{ _id: 'initial' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			// oxlint-disable-next-line anti-slop/no-reflect-apply -- Inject raw JavaScript throws beyond the SDK callback type at this boundary.
			Reflect.apply(fail, undefined, [cause])
			await tick()
			const state = rows.utils.getState()
			expect.soft(rows.toArray).toEqual([])
			expect.soft(state.status).toBe('error')
			expect.soft(state.error).toMatchObject({
				message:
					label === 'undefined' ? expect.stringMatching(/query|unknown|failed/i) : 'query failed',
				code: label === 'object' ? 'QUERY_FAILED' : expect.stringMatching(/\S/),
			})
		} finally {
			await rows.utils.close().catch(() => {})
		}
	})
