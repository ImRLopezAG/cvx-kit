// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter } from '../src/sync'
import {
	freshClient,
	clientBoundary,
	canAdmit,
	canAcknowledge,
	canPublish,
} from '../src/sync/client'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('preview:rows')
const key = JSON.stringify([1, 'A', 'collection', 'preview:rows', 'rows', null, '', '{}', true])
const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// freshClient reads the SDK's base client on both SDKs alike; each case runs once, alternating.
const sdks = ['simple', 'react'] as const
let next = 0
const sdkFor = () => sdks[next++ % sdks.length]!
{
	const sdk = sdkFor()
	test(`${sdk} standalone previews its initial cache and waits for authenticated publication`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write('A', key, '[{"_id":"saved"}]')
		const rows = kitCollection({ client: net.client, adapter, scope: 'A', id: 'rows', query })
		try {
			await rows.preload()
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
			net.open()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'anonymous' }])
			await pause()
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
			expect(await adapter.read('A', key)).toBe('[{"_id":"saved"}]')
			net.client.setAuth(
				async () => 'viewer-A',
				() => {},
			)
			await pause()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'authenticated' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			expect(rows.toArray.map((row) => row._id)).toEqual(['authenticated'])
		} finally {
			await rows.utils.close()
			await net.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} late first scope previews once and cannot reactivate after scope changes`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write('A', key, '[{"_id":"saved"}]')
		const kit = createKit({ client: net.client, adapter, scope: null })
		const rows = kit.collection({ id: 'rows', query })
		try {
			expect(kit.initialScope).toBeNull()
			await kit.setScope('A')
			expect(kit.initialScope).toBe('A')
			await rows.preload()
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
			await kit.setScope(null)
			expect(kit.initialScope).toBeNull()
			await kit.setScope('A')
			expect(kit.initialScope).toBeNull()
			await kit.setScope('B')
			expect(kit.initialScope).toBeNull()
		} finally {
			net.open()
			await kit.close()
			await net.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} failed or superseded first scope cannot designate a later scope as initial`, async () => {
		const net = nativeClient(sdk)
		let fail = true
		const kit = createKit({
			client: net.client,
			adapter: memoryAdapter(),
			scope: null,
			beforeScope: () => {
				if (fail) throw new Error('preparation refused')
			},
		})
		try {
			await expect(kit.setScope('A')).rejects.toThrow('preparation refused')
			expect(kit.initialScope).toBeNull()
			fail = false
			await kit.setScope('B')
			expect(kit.initialScope).toBeNull()
			await kit.setScope(null)
			const a = kit.setScope('A')
			const b = kit.setScope('B')
			await Promise.allSettled([a, b])
			expect(kit.initialScope).toBeNull()
		} finally {
			net.open()
			await kit.close()
			await net.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} superseding first assignment and purge revoke initial preview`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: null })
		try {
			const first = kit.setScope('A')
			const replacement = kit.setScope('B')
			await Promise.allSettled([first, replacement])
			expect(kit.initialScope).toBeNull()
			await kit.setScope('A')
			expect(kit.initialScope).toBeNull()
		} finally {
			net.open()
			await kit.close()
			await net.client.close()
		}
		const next = nativeClient(sdk)
		const initial = createKit({ client: next.client, adapter: memoryAdapter(), scope: 'A' })
		try {
			expect(initial.initialScope).toBe('A')
			await initial.purge()
			expect(initial.initialScope).toBeNull()
		} finally {
			next.open()
			await initial.close()
			await next.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} kit created 150ms after first connection previews during initial auth fetch`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		// Initialize the React client's lazy native transport before opening it.
		net.client.connectionState()
		net.open()
		let token!: (value: string | null) => void
		net.client.setAuth(
			() =>
				new Promise((resolve) => {
					token = resolve
				}),
			() => {},
		)
		await pause(150)
		await adapter.write('A', key, '[{"_id":"saved"}]')
		const calls: boolean[] = []
		const kit = createKit({
			client: net.client,
			adapter,
			scope: 'A',
			beforeScope: (_scope, { confirmed }) => {
				calls.push(confirmed)
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		try {
			expect(net.client.connectionState().connectionCount).toBe(1)
			expect(freshClient(net.client)).toBe(true)
			await rows.preload()
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved'])
			expect(calls).toEqual([false])
			expect(canAdmit(net.client)).toBe(false)
			expect(canAcknowledge(net.client)).toBe(false)
			expect(canPublish(net.client)).toBe(false)
			expect(await adapter.read('A', key)).toBe('[{"_id":"saved"}]')
			token('first')
			await pause()
			expect(freshClient(net.client)).toBe(false)
			expect(canAdmit(net.client)).toBe(false)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'live' }])
			await expect.poll(() => rows.utils.getState().status).toBe('live')
			expect(rows.toArray.map((row) => row._id)).toEqual(['live'])
			expect(calls).toEqual([false, true])
		} finally {
			token(null)
			await kit.close()
			await net.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} applied token before first socket open is not a blank initial client`, async () => {
		const net = nativeClient(sdk)
		net.client.setAuth(
			async () => 'first',
			() => {},
		)
		await pause()
		try {
			expect(net.client.connectionState().connectionCount).toBe(0)
			expect(freshClient(net.client)).toBe(false)
		} finally {
			net.open()
			await net.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} cached anonymous and authenticated hooks are not initial-preview evidence`, async () => {
		const net = nativeClient(sdk)
		const boundary = clientBoundary(net.client)
		if (!('onUpdate' in boundary)) throw new Error('Missing query boundary')
		const stop = boundary.onUpdate(query, {}, () => {})
		net.open()
		try {
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'anonymous' }])
			expect(freshClient(net.client)).toBe(false)
			net.client.setAuth(
				async () => 'first',
				() => {},
			)
			await pause()
			expect(freshClient(net.client)).toBe(false)
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'first' }])
			expect(freshClient(net.client)).toBe(false)
			net.client.setAuth(
				async () => 'second',
				() => {},
			)
			await pause()
			expect(freshClient(net.client)).toBe(false)
		} finally {
			stop()
			await net.client.close()
		}
	})
}

{
	const sdk = sdkFor()
	test(`${sdk} reconnect cannot erase previous identity history for preview`, async () => {
		const net = nativeClient(sdk)
		net.client.connectionState()
		net.open()
		try {
			net.client.setAuth(
				async () => 'first',
				() => {},
			)
			await pause()
			net.client.setAuth(
				async () => null,
				() => {},
			)
			await pause()
			net.disconnect()
			await net.reconnect()
			expect(net.client.connectionState().connectionCount).toBe(2)
			expect(freshClient(net.client)).toBe(false)
		} finally {
			await net.client.close()
		}
	})
}
