// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { restartClientQueries } from '../src/sync/client'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('restart:rows')
for (const sdk of ['simple', 'react'] as const) {
	for (const failure of ['stop', 'restart', 'both'] as const) {
		test(`${sdk}: ${failure} failure reports socket recovery and always attempts restart`, async () => {
			const net = nativeClient(sdk)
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
			// SAFETY: this fixture deliberately injects failures into the installed SDK socket.
			type SocketClient = { webSocketManager: { stop(): Promise<void>; tryRestart(): void } }
			const native: object = net.client
			// SAFETY: installed SDK fixtures expose the simple client or React sync field.
			const internals = native as { client?: SocketClient; sync?: SocketClient }
			const base = (internals.client ?? internals.sync)!
			const manager = base.webSocketManager
			const stop = vi.spyOn(manager, 'stop').mockImplementation(async () => {
				if (failure !== 'restart') throw new Error('stop failed')
			})
			const restart = vi.spyOn(manager, 'tryRestart').mockImplementation(() => {
				if (failure !== 'stop') throw new Error('restart failed')
			})
			try {
				expect(restartClientQueries(net.client)).toBe(true)
				await expect.poll(() => restart.mock.calls.length).toBe(1)
				await expect
					.poll(() => rows.utils.getState().error)
					.toMatchObject({ code: 'SOCKET_RESTART_FAILED' })
				expect(rows.utils.getState().status).toBe('error')
			} finally {
				stop.mockRestore()
				restart.mockRestore()
				await kit.close()
				await net.client.close()
			}
		})
	}
}
