// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('switch:private')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
// Every adapter once, SDK alternating.
for (const [sdk, kinds] of [
	['simple', ['memory', 'indexeddb']],
	['react', ['node', 'expo']],
] as const)
	test.each(kinds)(
		`${sdk} %s never emits old viewer rows after leaving a string scope`,
		async (kind) => {
			const fixture = await testStorage(kind)
			const net = nativeClient(sdk)
			const sentinel =
				'watchQuery' in net.client
					? net.client.watchQuery(query, {}).onUpdate(() => {})
					: net.client.onUpdate(query, {}, () => {})
			const kit = createKit({ client: net.client, adapter: fixture.store, scope: 'a' })
			const rows = kit.collection({ id: 'private', query })
			try {
				const ready = rows.preload()
				net.open()
				net.client.setAuth(
					async () => 'initial-A-token',
					() => {},
				)
				await tick()
				const id = net.adds()[0]!.queryId
				net.transition(id, 'success', [{ _id: 'a-private' }])
				await ready
				await rows.utils.awaitSync()
				const frames: string[][] = []
				const states: string[] = []
				const subscription = rows.subscribeChanges(() =>
					frames.push(rows.toArray.map((row) => row._id)),
				)
				const stop = rows.utils.subscribeState(() => states.push(rows.utils.getState().status))
				await kit.setScope(null)
				await tick()
				await tick()
				// The SDK still holds A and may emit it repeatedly during sign-out or token fetch.
				net.transition(id, 'success', [{ _id: 'a-private' }])
				await tick()
				expect(rows.toArray).toEqual([])
				expect(frames.flat()).not.toContain('a-private')
				expect(states).not.toContain('live')
				expect(rows.utils.getState().status).not.toBe('live')
				net.client.setAuth(
					async () => 'b-token',
					() => {},
				)
				await tick()
				net.transition(id, 'success', [{ _id: 'b-private' }])
				await tick()
				await kit.setScope('b')
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row._id)).toEqual(['b-private'])
				expect(frames.flat()).not.toContain('a-private')
				stop()
				subscription.unsubscribe()
			} finally {
				await kit.close()
				sentinel()
				await net.client.close()
				await fixture.cleanup()
			}
		},
	)
