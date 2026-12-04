// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { clientBoundary } from '../src/sync/client'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('authReturn:rows')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
	for (let i = 0; i < 12; i++) await tick()
}

// Each case runs on one SDK, alternating. Only the React client exposes clearAuth(); the simple
// client takes the null-token path, so 'clear' runs on React and 'null-token' on simple.
for (const sdk of ['simple'] as const)
	test(`${sdk}: unconsumed null-scope lazy collection reports transport online`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: null })
		const rows = kit.collection({ id: 'rows', query })
		const observed: boolean[] = []
		const stop = rows.utils.subscribeWrites(() => observed.push(rows.utils.getWriteState().online))
		try {
			net.open()
			await settle()
			expect(net.adds()).toEqual([])
			expect(rows.utils.getWriteState()).toMatchObject({ online: true, canDeliver: false })
			expect(observed).toContain(true)
			expect(net.adds()).toEqual([])
			await kit.close()
			observed.length = 0
			net.disconnect()
			await settle()
			expect(observed).toEqual([])
		} finally {
			stop()
			await kit.close()
			await net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk}: auth notifications reach both boundary modes and unsubscribe independently`, async () => {
		const net = nativeClient(sdk)
		const authenticated = clientBoundary(net.client)
		const anonymous = clientBoundary(net.client, false)
		const calls = [0, 0]
		const stopAuthenticated = authenticated.subscribeToConnectionState!(() => calls[0]++)
		const stopAnonymous = anonymous.subscribeToConnectionState!(() => calls[1]++)
		try {
			net.open()
			await settle()
			calls.fill(0)
			net.client.setAuth(
				async () => 'initial-A',
				() => {},
			)
			await settle()
			expect(calls[0]).toBeGreaterThan(0)
			expect(calls[1]).toBe(calls[0])
			stopAuthenticated()
			calls.fill(0)
			net.client.setAuth(
				async () => null,
				() => {},
			)
			await settle()
			expect(calls[0]).toBe(0)
			expect(calls[1]).toBeGreaterThan(0)
			stopAnonymous()
			calls.fill(0)
			net.client.setAuth(
				async () => 'returned-A',
				() => {},
			)
			await settle()
			expect(calls).toEqual([0, 0])
		} finally {
			stopAuthenticated()
			stopAnonymous()
			await net.client.close()
		}
	})

for (const [sdk, reset] of [
	['react', 'clear'],
	['simple', 'null-token'],
] as const)
	test(`${sdk}: ${reset} and same viewer returning retains historical rows and transport online`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query })
		const frames: { rows: string[]; status: string; online: boolean }[] = []
		const read = () => {
			frames.push({
				rows: rows.toArray.map((row) => row._id),
				status: rows.utils.getState().status,
				online: rows.utils.getWriteState().online,
			})
		}
		let release!: (token: string) => void
		const pendingToken = new Promise<string>((resolve) => {
			release = resolve
		})
		try {
			void rows.preload().catch(() => {})
			await settle()
			net.open()
			net.client.setAuth(
				async () => 'initial-A',
				() => {},
			)
			await settle()
			const id = net.adds().at(-1)!.queryId
			net.transition(id, 'success', [{ _id: 'saved-A' }])
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			expect(rows.utils.getState().status).toBe('live')
			const changes = rows.subscribeChanges(read)
			const state = rows.utils.subscribeState(read)
			const writes = rows.utils.subscribeWrites(read)
			try {
				if (reset === 'clear' && 'clearAuth' in net.client) net.client.clearAuth()
				else
					net.client.setAuth(
						async () => null,
						() => {},
					)
				await settle()
				read()
				expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved-A'])
				expect.soft(rows.utils.getState().status).toBe('historical')
				expect.soft(rows.utils.getWriteState()).toMatchObject({ online: true, canDeliver: false })
				// An anonymous server result cannot replace this viewer's retained base.
				net.transition(id, 'success', [{ _id: 'anonymous' }])
				await settle()
				net.client.setAuth(
					() => pendingToken,
					() => {},
				)
				await settle()
				read()
				expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved-A'])
				expect.soft(rows.utils.getState().status).toBe('historical')
				release('returned-A')
				await settle()
				read()
				expect.soft(rows.toArray.map((row) => row._id)).toEqual(['saved-A'])
				expect.soft(rows.utils.getWriteState()).toMatchObject({ online: true, canDeliver: false })
				expect.soft(frames.every((frame) => frame.rows.join() === 'saved-A')).toBe(true)
				expect.soft(frames.every((frame) => frame.online)).toBe(true)
				net.transition(id, 'success', [{ _id: 'returned-A' }])
				await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['returned-A'])
				await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
				expect(rows.utils.getState().status).toBe('live')
			} finally {
				changes.unsubscribe()
				state()
				writes()
			}
		} finally {
			release('returned-A')
			await kit.close()
			await net.client.close()
		}
	})

for (const sdk of ['simple'] as const)
	test(`${sdk}: ordinary forced token refresh keeps the existing viewer and transport online`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query })
		let release!: (token: string) => void
		const fresh = new Promise<string>((resolve) => {
			release = resolve
		})
		try {
			void rows.preload().catch(() => {})
			await settle()
			net.open()
			net.client.setAuth(
				({ forceRefreshToken }) => (forceRefreshToken ? fresh : Promise.resolve('cached-A')),
				() => {},
			)
			await settle()
			const id = net.adds().at(-1)!.queryId
			net.transition(id, 'success', [{ _id: 'saved-A' }])
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			expect(rows.utils.getState().status).toBe('live')
			release('fresh-A')
			await settle()
			expect(rows.utils.getState().status).toBe('live')
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved-A'])
			expect(rows.utils.getWriteState()).toMatchObject({ online: true, canDeliver: false })
			net.transition(id, 'success', [], undefined, true)
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			expect(rows.toArray.map((row) => row._id)).toEqual(['saved-A'])
		} finally {
			release('fresh-A')
			await kit.close()
			await net.client.close()
		}
	})

for (const sdk of ['react'] as const)
	test(`${sdk}: explicit null and a different viewer remain empty until that viewer's own answer`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
		const rows = kit.collection({ id: 'rows', query })
		try {
			void rows.preload().catch(() => {})
			await settle()
			net.open()
			net.client.setAuth(
				async () => 'viewer-A',
				() => {},
			)
			await settle()
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'private-A' }])
			await expect.poll(() => rows.utils.getWriteState().canDeliver).toBe(true)
			await kit.setScope(null)
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).not.toBe('live')
			if ('clearAuth' in net.client) net.client.clearAuth()
			else
				net.client.setAuth(
					async () => null,
					() => {},
				)
			await settle()
			net.client.setAuth(
				async () => 'viewer-B',
				() => {},
			)
			await settle()
			await kit.setScope('B')
			expect(rows.toArray).toEqual([])
			expect(rows.utils.getState().status).not.toBe('live')
			net.transition(net.adds().at(-1)!.queryId, 'success', [{ _id: 'private-B' }])
			await expect.poll(() => rows.toArray.map((row) => row._id)).toEqual(['private-B'])
			expect(rows.toArray.map((row) => row._id)).not.toContain('private-A')
		} finally {
			await kit.close()
			await net.client.close()
		}
	})
