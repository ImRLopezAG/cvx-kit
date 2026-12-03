import { nativeClient } from './native-client.ts'
import { createKit } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'
import { makeFunctionReference } from 'convex/server'

/** Two real SDKs in separate documents, with only server delivery controlled. */
export async function peerRecoveryBrowser({ sdk, name, resultKind }) {
	const net = nativeClient(sdk)
	const adapter = await indexedDbAdapter({ name })
	const query = makeFunctionReference('peer:rows')
	const kit = createKit({ client: net.client, adapter, scope: 'A' })
	const definition = { id: 'rows', query }
	if (resultKind === 'page') definition.pageSize = 2
	const rows = kit.collection(definition)
	const value = (id) =>
		resultKind === 'page'
			? { page: [{ _id: id }], continueCursor: '', isDone: true }
			: [{ _id: id }]
	const ready = rows.preload()
	net.client.setAuth(async () => 'viewer-A')
	await new Promise((resolve) => setTimeout(resolve, 10))
	net.open()
	const input = net.adds()[0].args[0]
	const keep =
		'onUpdate' in net.client
			? net.client.onUpdate(
					query,
					input,
					() => {},
					() => {},
				)
			: net.client.watchQuery(query, input).onUpdate(() => {})
	net.transition(net.adds()[0].queryId, 'success', value('private'))
	await ready
	await rows.utils.awaitSync()
	return {
		state: () => ({
			status: rows.utils.getState().status,
			code: rows.utils.getState().error?.code,
			rows: rows.toArray.map((row) => row._id),
			connected: net.client.connectionState().isWebSocketConnected,
		}),
		refuse: () => net.transition(net.adds()[0].queryId, 'failure'),
		answer: (id) => net.transition(net.adds()[0].queryId, 'success', value(id)),
		reopen: () => net.reconnect(),
		async close() {
			keep()
			await kit.close()
			await net.client.close()
			await adapter.close()
		},
	}
}
