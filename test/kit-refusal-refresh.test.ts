// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, memoryAdapter, type KitClient } from '../src/sync'
import { LocalClientError, stateError } from '../src/sync/client'
import { ScopeRetiredError } from '../src/sync/opened-scopes'
import { queryRefusal } from '../src/sync/refusal'

// A frozen cause is the stricter case (no writes at all); sealing takes the same path.
for (const immutable of [Object.freeze]) {
	for (const kind of ['local', 'abort', 'timeout', 'retired'] as const) {
		test(`${immutable.name} ${kind}: normalization preserves lifecycle provenance`, () => {
			const cause = immutable(
				kind === 'local'
					? new LocalClientError('owner closed', 'KIT_SCOPE_UNAVAILABLE')
					: kind === 'retired'
						? new ScopeRetiredError(true)
						: Object.assign(new Error('request ended'), {
								name: kind === 'abort' ? 'AbortError' : 'TimeoutError',
							}),
			)
			const normalized = stateError(cause)
			expect.soft(normalized.message).toBe(cause.message)
			expect.soft(normalized.name).toBe(cause.name)
			expect.soft(normalized.code).toEqual(expect.stringMatching(/\S/))
			if (kind === 'local') {
				expect.soft(normalized).toBeInstanceOf(LocalClientError)
				expect.soft(normalized.code).toBe('KIT_SCOPE_UNAVAILABLE')
			} else if (kind === 'retired') {
				expect.soft(normalized).toBeInstanceOf(ScopeRetiredError)
				expect.soft(normalized).toMatchObject({ code: 'SCOPE_RETIRED', storageReplaced: true })
			}
			if (kind !== 'retired') expect.soft(queryRefusal(normalized)).toBe(false)
		})
	}
}

type Row = { _id: string; text: string }
const arrayQuery = makeFunctionReference<'query', {}, Row[]>('refusal-refresh:array')
const recordQuery = makeFunctionReference<'query', {}, Row | null>('refusal-refresh:record')
const pageQuery = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: Row[]; continueCursor: string; isDone: boolean }
>('refusal-refresh:page')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const kind of ['array', 'record', 'paginated'] as const) {
	test(`${kind}: explicit query refresh recovers subscription refusal without reload or another callback`, async () => {
		const answer = (text: string) => {
			const row = { _id: 'one', text }
			return kind === 'paginated'
				? { page: [row], continueCursor: '', isDone: true }
				: kind === 'record'
					? row
					: [row]
		}
		let receive!: (value: never) => void
		let fail!: (cause: Error) => void
		let queryCalls = 0
		let subscriptions = 0
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const client: KitClient = {
			onUpdate(_ref, _args, yes, no) {
				subscriptions++
				// SAFETY: each test installs exactly one of the result shapes above.
				receive = yes as (value: never) => void
				fail = no!
				return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
			},
			async query() {
				queryCalls++
				await gate
				// SAFETY: the selected query reference and answer share this test's shape.
				return answer('recovered') as never
			},
		}
		const common = { id: 'rows', scope: 'viewer', client, adapter: memoryAdapter() }
		const rows =
			kind === 'paginated'
				? kitCollection({ ...common, query: pageQuery, pageSize: 2 })
				: kind === 'record'
					? kitCollection({ ...common, query: recordQuery })
					: kitCollection({ ...common, query: arrayQuery })
		let refreshed: Promise<void> | undefined
		try {
			void rows.preload().catch(() => {})
			await tick()
			// SAFETY: controlled subscription has the same selected result type as query().
			receive(answer('private') as never)
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			expect(rows.toArray.map((row) => row.text)).toEqual(['private'])
			fail(Object.assign(new Error('access refused'), { code: 'UNAUTHENTICATED' }))
			await expect.poll(() => rows.utils.getState().status).toBe('error')
			expect(rows.toArray).toEqual([])
			await expect(rows.utils.awaitSync()).rejects.toMatchObject({
				message: 'access refused',
				code: 'UNAUTHENTICATED',
			})
			const attached = subscriptions
			let settled = false
			refreshed = rows.utils.refresh()
			void refreshed.then(
				() => {
					settled = true
				},
				() => {},
			)
			// Also bounds the paginated restoring path, which otherwise waits indefinitely.
			await expect.poll(() => queryCalls, { timeout: 300 }).toBe(1)
			expect(rows.toArray).toEqual([])
			release()
			await expect.poll(() => settled, { timeout: 300 }).toBe(true)
			await refreshed
			expect.soft(rows.toArray.map((row) => row.text)).toEqual(['recovered'])
			expect.soft(rows.utils.getState()).toMatchObject({ status: 'live', error: undefined })
			expect.soft(subscriptions).toBe(attached)
			let synced = false
			void rows.utils.awaitSync().then(
				() => {
					synced = true
				},
				() => {},
			)
			await expect.poll(() => synced, { timeout: 300 }).toBe(true)
		} finally {
			release()
			await rows.utils.close()
			await refreshed?.catch(() => {})
		}
	})
}

test('subscription-only custom client refresh recovers refusal on its replacement callback', async () => {
	let receive!: (value: Row[]) => void
	let fail!: (cause: Error) => void
	let subscriptions = 0
	const client: KitClient = {
		onUpdate(_ref, _args, yes, no) {
			subscriptions++
			receive = yes
			fail = no!
			return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined })
		},
	}
	const rows = kitCollection({
		id: 'subscription-only',
		query: arrayQuery,
		client,
		adapter: memoryAdapter(),
		scope: 'viewer',
	})
	try {
		void rows.preload().catch(() => {})
		await tick()
		receive([{ _id: 'one', text: 'private' }])
		await expect.poll(() => rows.utils.getState().status).toBe('live')
		fail(new Error('refused'))
		await expect.poll(() => rows.toArray.length).toBe(0)
		const attached = subscriptions
		let settled = false
		void rows.utils.refresh().then(
			() => {
				settled = true
			},
			() => {},
		)
		await expect.poll(() => subscriptions).toBe(attached + 1)
		receive([{ _id: 'one', text: 'recovered' }])
		await expect.poll(() => settled, { timeout: 300 }).toBe(true)
		expect(rows.toArray.map((row) => row.text)).toEqual(['recovered'])
		expect(rows.utils.getState()).toMatchObject({ status: 'live', error: undefined })
	} finally {
		await rows.utils.close()
	}
})
