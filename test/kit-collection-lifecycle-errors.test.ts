// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, type KitClient } from '../src/sync/collection'
import { memoryAdapter } from '../src/sync/persistence'
import { createKit as lazyKit } from '../src/sync/lazy'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('lifecycle:rows')
const mutation = makeFunctionReference<'mutation', {}, null>('lifecycle:write')
function client(): Extract<KitClient, { onUpdate: unknown }> {
	return {
		onUpdate(_ref, _args, receive) {
			queueMicrotask(() => receive([{ _id: 'row' }]))
			const stop = () => {}
			return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
		},
	}
}

for (const mode of ['kit', 'standalone'] as const)
	test(`${mode} close reports a real TanStack cleanup rejection`, async () => {
		const options = { client: client(), scope: 'viewer', adapter: memoryAdapter(), auth: false }
		const kit = mode === 'kit' ? createKit(options) : undefined
		const rows = kit ? kit.collection({ id: 'rows', query }) : kitCollection({ ...options, id: 'rows', query })
		await rows.preload()
		await rows.utils.awaitSync()
		const failure = new Error('dependent cleanup failed')
		const off = rows._onCleanupStart(() => { throw failure })
		// Observe the real rejecting cleanup promise so the red run measures the
		// missing host outcome without introducing an unhandled rejection.
		const cleanup = rows.cleanup.bind(rows)
		const calls = vi.spyOn(rows, 'cleanup').mockImplementation((options) => {
			const pending = cleanup(options)
			void pending.catch(() => {})
			return pending
		})
		try {
			await expect(kit ? kit.close() : rows.utils.close()).rejects.toMatchObject({
				code: 'COLLECTION_CLEANUP_FAILED', cause: failure,
			})
			expect(calls).toHaveBeenCalled()
			if (!kit) expect(rows.utils.getState().persistenceError).toMatchObject({ code: 'COLLECTION_CLEANUP_FAILED' })
		} finally {
			off()
			calls.mockRestore()
			await rows.cleanup({ dependents: true })
		}
	})

test('deferred subscription attachment failure reaches collection observers and awaitSync', async () => {
	const failure = new Error('transport cannot attach')
	const transport = client()
	const attach = vi.spyOn(transport, 'onUpdate').mockImplementation(() => { throw failure })
	const kit = createKit({ client: transport, scope: 'viewer', adapter: memoryAdapter(), beforeScope: async () => {} })
	const rows = kit.collection({ id: 'rows', query })
	const observed: unknown[] = []
	const off = rows.utils.subscribeState(() => observed.push(rows.utils.getState().error))
	void rows.preload().catch(() => {})
	try {
		await expect.poll(() => attach.mock.calls.length).toBeGreaterThan(0)
		await expect.poll(() => rows.utils.getState().error, { timeout: 500 }).toMatchObject({
			code: 'QUERY_SUBSCRIPTION_FAILED', cause: failure,
		})
		expect(observed).toContainEqual(expect.objectContaining({ code: 'QUERY_SUBSCRIPTION_FAILED' }))
		await expect(rows.utils.awaitSync()).rejects.toMatchObject({ code: 'QUERY_SUBSCRIPTION_FAILED' })
	} finally {
		off()
		await kit.close()
	}
})

for (const mode of ['lazy', 'engine', 'standalone'] as const)
	test(`${mode} throwing channel release still clears rows and settles an unresolved write`, async () => {
		let throwing = false
		const releases: number[] = []
		const channel = {
			publish() {},
			subscribe() {
				const index = releases.push(0) - 1
				return () => {
					releases[index]++
					if (throwing) throw new Error('channel release failed')
				}
			},
		}
		const send = vi.fn(() => new Promise<never>(() => {}))
		const options = { client: { ...client(), mutation: send }, scope: 'viewer', auth: false, adapter: memoryAdapter(), channel }
		const kit = mode === 'lazy' ? lazyKit(options) : mode === 'engine' ? createKit(options) : undefined
		const declaration = { id: 'rows', query, mutations: { write: mutation } }
		const rows = kit ? kit.collection(declaration) : kitCollection({ ...options, ...declaration })
		await rows.preload()
		await rows.utils.awaitSync()
		const reply = rows.mutations.write({})
		let callerError: unknown
		void reply.catch((cause) => { callerError = cause })
		await reply.stored
		await expect.poll(() => send.mock.calls.length).toBe(1)
		expect(rows.toArray.map((row) => row._id)).toEqual(['row'])
		throwing = true
		const close = () => kit ? kit.close() : rows.utils.close()
		const ending = close()
		if (kit) expect(close()).toBe(ending)
		const outcome = await ending.then(() => undefined, (cause) => cause)
		expect.soft(outcome).toMatchObject({ code: 'CHANNEL_UNSUBSCRIBE_FAILED' })
		expect.soft(rows.toArray).toEqual([])
		await expect.poll(() => callerError, { timeout: 500 }).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' })
		await expect(close()).rejects.toBe(outcome)
		expect(releases.every((count) => count <= 1)).toBe(true)
	})

test('early channel release failure during hydration is reported once and retained by close', async () => {
	const failure = new Error('early release failed')
	const releases: number[] = []
	const kit = lazyKit({
		client: client(), scope: 'viewer', adapter: memoryAdapter(), auth: false,
		channel: {
			publish() {},
			subscribe() {
				const index = releases.push(0) - 1
				return () => {
					releases[index]++
					if (index === 0) throw failure
				}
			},
		},
	})
	const reported = vi.fn()
	kit.subscribeScopeErrors(reported)
	const rows = kit.collection({ id: 'rows', query })
	await rows.preload()
	await rows.utils.awaitSync()
	expect(reported).toHaveBeenCalledWith(expect.objectContaining({ code: 'CHANNEL_UNSUBSCRIBE_FAILED' }))
	await expect(kit.close()).rejects.toBe(failure)
	await expect(kit.close()).rejects.toBe(failure)
	expect(rows.toArray).toEqual([])
	expect(releases[0]).toBe(1)
	expect(releases.every((count) => count === 1)).toBe(true)
})
