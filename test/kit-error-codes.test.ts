// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import {
	createKit,
	kitCollection,
	memoryAdapter,
	checkPersistence,
	type KitClient,
} from '../src/sync'

import { deliveryQueue } from '../src/sync/delivery'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('errorCodes:rows')
const pages = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('errorCodes:pages')
const mutation = makeFunctionReference<'mutation', {}, null>('errorCodes:write')
function client(): KitClient {
	return {
		onUpdate(_ref, _args, receive) {
			queueMicrotask(() => receive([]))
			const stop = () => {}
			return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
		},
		connectionState: () => ({ isWebSocketConnected: false }),
		// SAFETY: this fixture's only executed query returns row arrays.
		query: (async () => []) as NonNullable<KitClient['query']>,
		// SAFETY: the declared mutation returns null and stays unsent while offline.
		mutation: (async () => null) as NonNullable<KitClient['mutation']>,
	}
}

for (const entry of ['kit', 'standalone'] as const)
	test(`${entry}: invalid pageSize has a readable error code`, async () => {
		const options = { client: client(), adapter: memoryAdapter(), scope: 'A', auth: false }
		const kit = createKit(options)
		try {
			await expect(
				Promise.resolve().then(() =>
					entry === 'kit'
						? kit.collection({ id: 'rows', query: pages, pageSize: 0 })
						: kitCollection({ ...options, id: 'rows', query: pages, pageSize: 0 }),
				),
			).rejects.toMatchObject({
				message: 'pageSize must be a positive safe integer',
				code: expect.any(String),
			})
		} finally {
			await kit.close()
		}
	})

test('release with a stored offline write rejects with a readable error code', async () => {
	const kit = createKit({ client: client(), adapter: memoryAdapter(), scope: 'A', auth: false })
	const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
	try {
		await rows.preload()
		await rows.utils.awaitSync()
		const reply = rows.mutations.write({})
		void reply.catch(() => {})
		await reply.stored
		expect(rows.utils.getWriteState().pendingCount).toBe(1)
		await expect(rows.utils.release()).rejects.toMatchObject({
			message: 'Finish or discard pending session writes before releasing a collection',
			code: expect.any(String),
		})
	} finally {
		await kit.close()
	}
})

test('released standalone loadMore and query aliases retain readable error codes', async () => {
	const rows = kitCollection({
		client: client(),
		adapter: memoryAdapter(),
		scope: 'A',
		auth: false,
		id: 'rows',
		query,
		queries: { fresh: query },
	})
	try {
		await rows.preload()
		await rows.utils.awaitSync()
		await rows.utils.release()
		await expect(rows.loadMore()).rejects.toMatchObject({
			message: expect.any(String),
			code: expect.any(String),
		})
		await expect(rows.queries.fresh!({})).rejects.toMatchObject({
			message: expect.any(String),
			code: expect.any(String),
		})
	} finally {
		await rows.utils.close()
	}
})

for (const option of ['failedMaxAgeMs', 'failedMaxEntries'] as const)
	test(`invalid public writes.${option} retains RangeError and has a readable code`, async () => {
		let close = async () => {}
		const error = await Promise.resolve()
			.then(() => {
				const rows = kitCollection({
					client: client(),
					adapter: memoryAdapter(),
					scope: 'A',
					auth: false,
					id: 'invalid-retention',
					query,
					writes: { [option]: -1 },
				})
				close = () => rows.utils.close().catch(() => {})
				return rows.preload()
			})
			.then(
				() => undefined,
				(cause: Error) => cause,
			)
		try {
			expect(error).toBeInstanceOf(RangeError)
			expect(error).toMatchObject({
				message:
					option === 'failedMaxAgeMs'
						? 'failedMaxAgeMs must be finite and nonnegative'
						: 'failedMaxEntries must be a nonnegative safe integer',
				code: expect.any(String),
			})
		} finally {
			await close()
		}
	})

test('cleanup-only persistence failure retains AggregateError and child messages with a code', async () => {
	const base = memoryAdapter()
	let cleanupFailures = 0
	const error = await checkPersistence({
		...base,
		async unmark(scope, key, expected) {
			// The conformance body unmarks owned generations explicitly; only its final
			// cleanup removes this marker without a generation.
			if (key === 'owned' && expected === undefined) {
				cleanupFailures++
				throw new Error('cleanup-only marker failure')
			}
			await base.unmark(scope, key, expected)
		},
	}).then(
		() => undefined,
		(cause: AggregateError) => cause,
	)
	expect(cleanupFailures).toBe(1)
	expect(error).toBeInstanceOf(AggregateError)
	expect(error?.errors).toHaveLength(1)
	expect(error?.errors[0]).toBeInstanceOf(Error)
	expect(error?.errors[0]).toMatchObject({ message: 'unmark:"owned": cleanup-only marker failure' })
	expect(error).toMatchObject({
		message: 'unmark:"owned": cleanup-only marker failure',
		code: expect.any(String),
	})
})

for (const option of ['failedMaxAgeMs', 'failedMaxEntries'] as const)
	test(`delivery constructor ${option} retains RangeError with a readable code`, async () => {
		const error = await Promise.resolve()
			.then(() =>
				deliveryQueue({
					storage: memoryAdapter(),
					scope: 'invalid-retention-direct',
					online: () => false,
					ledger: <T>(action: () => Promise<T>) => action(),
					execute: async () => null,
					[option]: -1,
				}),
			)
			.then(
				() => undefined,
				(cause: Error) => cause,
			)
		expect(error).toBeInstanceOf(RangeError)
		expect(error).toMatchObject({
			message:
				option === 'failedMaxAgeMs'
					? 'failedMaxAgeMs must be finite and nonnegative'
					: 'failedMaxEntries must be a nonnegative safe integer',
			code: expect.any(String),
		})
	})

for (const failure of [
	{ name: 'Error', value: new Error('disk admission failed') },
	{ name: 'object', value: { message: 'disk admission failed', code: 'DISK_DENIED' } },
	{ name: 'string', value: 'disk admission failed' },
	{ name: 'undefined', value: undefined },
])
	test(`storage admission ${failure.name} rejection codes stored receipt, caller, and close`, async () => {
		const base = memoryAdapter()
		const kit = createKit({
			client: client(),
			scope: 'A',
			auth: false,
			adapter: {
				...base,
				outbox(scope, change, select) {
					return base.outbox!(
						scope,
						(state) => {
							const before = state.entries.length
							const answer = change(state)
							if (state.entries.length > before) throw failure.value
							return answer
						},
						select,
					)
				},
			},
		})
		const rows = kit.collection({ id: 'rows', query, mutations: { write: mutation } })
		try {
			await rows.preload()
			await rows.utils.awaitSync()
			const reply = rows.mutations.write({})
			const [storedError, replyError] = await Promise.all([
				reply.stored.then(
					() => undefined,
					(cause: Error) => cause,
				),
				reply.then(
					() => undefined,
					(cause: Error) => cause,
				),
			])
			const closeError = await kit.close().then(
				() => undefined,
				(cause: Error) => cause,
			)
			for (const { seam, error } of [
				{ seam: 'stored', error: storedError },
				{ seam: 'reply', error: replyError },
				{ seam: 'close', error: closeError },
			]) {
				expect.soft(error, seam).toBeInstanceOf(Error)
				expect.soft(error, seam).toMatchObject({
					code: expect.any(String),
					message: failure.name === 'undefined' ? expect.any(String) : 'disk admission failed',
				})
			}
			expect(await base.outbox!('A', (state) => state.entries)).toEqual([])
		} finally {
			await kit.close().catch(() => {})
		}
	})
