// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, type KitClient } from '../src/sync'
import { clientBoundary, clientError, subscribeClientError } from '../src/sync/client'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('reconcile:rows')
const write = makeFunctionReference<'mutation', {}, null>('reconcile:write')
type NativeProbe = {
	nextRequestId: number
	requestManager: {
		inflightRequests: Map<number, { status: { status: string; ts?: object } }>
		removeCompleted: Function
	}
	notifyOnQueryResultChanges: Function
	remoteQuerySet: { timestamp(): object }
}
function probe(client: KitClient) {
	// SAFETY: controlled fault injection into the real simple/React SDK fixture.
	const fields = client as { client?: NativeProbe; sync?: NativeProbe }
	return (fields.client ?? fields.sync)!
}
const staticFaults = [
	'requestManager',
	'inflightRequests',
	'removeCompleted',
	'notifyOnQueryResultChanges',
	'timestamp',
	'nextRequestId',
] as const
function removeHook(base: NativeProbe, fault: (typeof staticFaults)[number]) {
	const target =
		fault === 'timestamp'
			? base.remoteQuerySet
			: fault === 'inflightRequests' || fault === 'removeCompleted'
				? base.requestManager
				: base
	const descriptor = Object.getOwnPropertyDescriptor(target, fault)
	Object.defineProperty(target, fault, { value: undefined, configurable: true, writable: true })
	return () => {
		if (descriptor) Object.defineProperty(target, fault, descriptor)
		else Reflect.deleteProperty(target, fault)
	}
}
// Each fault is probed once; the SDK alternates so both private layouts (client/sync) stay covered.
const sdkAt = (index: number) => (index % 2 ? 'react' : 'simple')
for (const [index, fault] of staticFaults.entries())
	test(`${sdkAt(index)}: missing ${fault} refuses native fresh reads`, async () => {
		const net = nativeClient(sdkAt(index))
		const stop =
			'watchQuery' in net.client
				? net.client.watchQuery(query, {}).onUpdate(() => {})
				: net.client.onUpdate(query, {}, () => {})
		net.open()
		net.transition(net.adds()[0]!.queryId, 'success', [])
		await Promise.resolve()
		const restore = removeHook(probe(net.client), fault)
		try {
			await expect(
				Promise.race([
					clientBoundary(net.client, false).query!(query, {}),
					new Promise((resolve) => setTimeout(() => resolve('still pending'), 25)),
				]),
			).rejects.toMatchObject({
				code: 'LOCAL_CLIENT_ERROR',
				message: 'The installed Convex SDK is unsupported for fresh reads',
			})
			const boundary = clientBoundary(net.client, false)
			const notified = vi.fn()
			const off = subscribeClientError(boundary, notified)
			try {
				await expect(boundary.mutation!(write, {})).rejects.toMatchObject({
					code: 'NATIVE_RECONCILIATION_FAILED',
				})
				expect(clientError(boundary)).toMatchObject({ code: 'NATIVE_RECONCILIATION_FAILED' })
				expect(notified).toHaveBeenCalledTimes(1)
				expect(net.mutations()).toHaveLength(0)
			} finally {
				off()
			}
		} finally {
			restore()
			stop()
			await net.client.close()
		}
	})
for (const [index, fault] of ([...staticFaults, 'completedTimestamp'] as const).entries())
	test(`${sdkAt(index + 1)}: ${fault} drift reports once and stops reconciliation inspection`, async () => {
		const net = nativeClient(sdkAt(index + 1))
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: 'A',
			auth: false,
		})
		const rows = kit.collection({ id: 'rows', query })
		const ready = rows.preload()
		net.open()
		await expect.poll(() => net.adds().length).toBe(1)
		net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'one' }])
		await ready
		await rows.utils.awaitSync()
		const base = probe(net.client)
		const boundary = clientBoundary(net.client, false)
		const notified = vi.fn()
		const off = subscribeClientError(boundary, notified)
		vi.useFakeTimers()
		const reply = boundary.mutation!(write, {})
		void reply.catch(() => {})
		await vi.advanceTimersByTimeAsync(0)
		const request = base.requestManager.inflightRequests.get(net.mutations()[0]!.requestId!)!
		let restore: () => void
		if (fault === 'completedTimestamp') {
			net.resolveMutation()
			const ts = request.status.ts
			request.status.ts = {}
			restore = () => {
				request.status.ts = ts
			}
		} else restore = removeHook(base, fault)
		const timestamp = fault === 'timestamp' ? undefined : vi.spyOn(base.remoteQuerySet, 'timestamp')
		try {
			await vi.advanceTimersByTimeAsync(250)
			expect(rows.utils.getState()).toMatchObject({
				status: 'error',
				error: { code: 'NATIVE_RECONCILIATION_FAILED' },
			})
			expect(notified).toHaveBeenCalledTimes(1)
			const inspections = timestamp?.mock.calls.length
			await vi.advanceTimersByTimeAsync(2000)
			expect(notified).toHaveBeenCalledTimes(1)
			expect(timestamp?.mock.calls.length).toBe(inspections)
			restore()
			timestamp?.mockRestore()
			if (fault !== 'completedTimestamp') net.resolveMutation()
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'one' }])
			await expect(reply).resolves.toBeNull()
			expect(rows.utils.getState().error).toBeUndefined()
		} finally {
			restore()
			timestamp?.mockRestore()
			off()
			vi.useRealTimers()
			await kit.close()
			await net.client.close()
		}
	})
for (const sdk of ['simple'] as const)
	test(`${sdk}: a subsequently settled request clears its reconciliation failure`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A', auth: false })
		const rows = kit.collection({ id: 'rows', query, mutations: { write } })
		const ready = rows.preload()
		net.open()
		await expect.poll(() => net.adds().length).toBe(1)
		net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'one' }])
		await ready
		await rows.utils.awaitSync()
		// SAFETY: the test injects one private timestamp failure into the actual SDK.
		type NativeTimestamp = { lessThanOrEqual(other: NativeTimestamp): boolean }
		type TimestampClient = { remoteQuerySet: { timestamp(): NativeTimestamp } }
		const native: object = net.client
		// SAFETY: installed SDK fixtures expose the simple client or React sync field.
		const internals = native as { client?: TimestampClient; sync?: TimestampClient }
		const base = (internals.client ?? internals.sync)!
		const reply = rows.mutations.write({})
		await expect.poll(() => net.mutations().length).toBe(1)
		const timestamp = vi.spyOn(base.remoteQuerySet, 'timestamp').mockImplementationOnce(() => {
			throw new Error('temporary SDK timestamp failure')
		})
		try {
			await expect
				.poll(() => rows.utils.getState().error)
				.toMatchObject({ code: 'NATIVE_RECONCILIATION_FAILED' })
			timestamp.mockRestore()
			net.resolveMutation()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'one' }])
			await expect(reply).resolves.toBeNull()
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			expect(rows.utils.getState().error).toBeUndefined()
		} finally {
			timestamp.mockRestore()
			await kit.close()
			await net.client.close()
		}
	})
