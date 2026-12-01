// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:warning')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk} warns once in dev for an already visible unconfirmed identity, never for pending or production`, async () => {
		const net = nativeClient(sdk)
		const stop =
			'watchQuery' in net.client
				? net.client.watchQuery(query, {}).onUpdate(() => {})
				: net.client.onUpdate(query, {}, () => {})
		net.open()
		net.transition(net.adds()[0]!.queryId, 'success', [])
		net.client.setAuth(
			async () => 'fixture-token',
			() => {},
		)
		await tick()
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const pending = createKit({ client: net.client, scope: null })
		const production = createKit({ client: net.client, scope: 'production' })
		const first = createKit({ client: net.client, scope: 'first' }),
			second = createKit({ client: net.client, scope: 'second' })
		try {
			vi.stubEnv('NODE_ENV', 'production')
			production.collection({ id: 'production', query })
			expect(warning).not.toHaveBeenCalled()
			vi.stubEnv('NODE_ENV', 'development')
			pending.collection({ id: 'pending', query })
			expect(warning).not.toHaveBeenCalled()
			first.collection({ id: 'first', query })
			second.collection({ id: 'second', query })
			expect(warning).toHaveBeenCalledTimes(1)
			expect(warning.mock.calls[0]![0]).toContain('scope: null')
		} finally {
			await Promise.all([pending.close(), production.close(), first.close(), second.close()])
			warning.mockRestore()
			vi.unstubAllEnvs()
			stop()
			await net.client.close()
		}
	})
