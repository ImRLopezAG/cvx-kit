// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'
import { clientBoundary, LocalClientError } from '../src/sync/client'
import type { DeliveryWrite } from '../src/sync/delivery'
import { refusalIdentity } from '../src/sync/refusal'
import { nativeClient } from './fixture-sync/native-client'
import { testStorage } from './fixture-sync/stores'

function sdkInternals(client: KitClient) {
	const base = 'sync' in client ? client.sync : 'client' in client ? client.client : undefined
	if (!base) throw new Error('Expected installed native SDK internals')
	// SAFETY: the fixture intentionally changes the installed SDK's known private fields.
	return base as { state: object; remoteQuerySet: object }
}

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:identity')
const wait = () => new Promise<void>((resolve) => setImmediate(resolve))
// Each adapter keeps its refusal marker under one row; the SDK alternates across rows.
for (const [sdk, kinds] of [
	['simple', ['memory', 'indexeddb']],
	['react', ['node', 'expo']],
] as const) {
	test.each(kinds)(
		`${sdk} %s requires the current identity's confirming transition`,
		async (kind) => {
			const fixture = await testStorage(kind),
				net = nativeClient(sdk)
			const stop =
				'watchQuery' in net.client
					? net.client.watchQuery(query, {}).onUpdate(() => {})
					: net.client.onUpdate(query, {}, () => {})
			const scope = 'new-viewer',
				refusal = refusalIdentity(scope, 'rows:identity', {})
			const saved = async () =>
				Promise.all(
					(await fixture.store.entries(scope)).map((e) => fixture.store.read(scope, e.key)),
				)
			net.open()
			net.client.setAuth(
				async () => 'initial-token',
				() => {},
			)
			await wait()
			const id = net.adds()[0]!.queryId
			net.transition(id, 'success', [{ _id: 'previous-viewer-secret' }])
			await wait()
			if ('clearAuth' in net.client) net.client.clearAuth()
			else net.client.client.clearAuth()
			await fixture.store.mark(scope, refusal)
			const rows = kitCollection({
				id: 'private',
				scope,
				adapter: fixture.store,
				client: net.client,
				query,
			})
			try {
				void rows.preload().catch(() => {})
				await wait()
				await wait()
				expect(rows.toArray).toEqual([])
				expect(await fixture.store.pending(scope)).toContain(refusal)
				expect(await saved()).toEqual([])
				net.client.setAuth(
					async () => 'current-token',
					() => {},
				)
				await wait()
				net.transition(id, 'success', [{ _id: 'current-viewer' }])
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row._id)).toEqual(['current-viewer'])
				await expect.poll(async () => JSON.stringify(await saved())).toContain('current-viewer')
				expect(await fixture.store.pending(scope)).not.toContain(refusal)
			} finally {
				await rows.utils.close()
				stop()
				await net.client.close()
				await fixture.cleanup()
			}
		},
	)
	test(`${sdk} prewarmed server values satisfy first read and refresh`, async () => {
		const net = nativeClient(sdk)
		const stop =
			'watchQuery' in net.client
				? net.client.watchQuery(query, {}).onUpdate(() => {})
				: net.client.onUpdate(query, {}, () => {})
		net.open()
		net.client.setAuth(
			async () => 'initial-token',
			() => {},
		)
		await wait()
		net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'cached' }])
		await wait()
		const rows = kitCollection({ id: 'warm', scope: 'warm', client: net.client, query })
		try {
			await expect(clientBoundary(net.client).query!(query, {})).resolves.toEqual([
				{ _id: 'cached' },
			])
			void rows.preload().catch(() => {})
			await rows.utils.refresh()
			await rows.utils.awaitSync()
			expect(rows.utils.getState().status).toBe('live')
		} finally {
			await rows.utils.close()
			stop()
			await net.client.close()
		}
	})
	test(`${sdk} missing native evidence methods reject reads locally while live rows flow`, async () => {
		const net = nativeClient(sdk)
		const stop =
			'watchQuery' in net.client
				? net.client.watchQuery(query, {}).onUpdate(() => {})
				: net.client.onUpdate(query, {}, () => {})
		net.open()
		net.client.setAuth(
			async () => 'initial-token',
			() => {},
		)
		await wait()
		net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'cached' }])
		await wait()
		const base = 'watchQuery' in net.client ? sdkInternals(net.client) : net.client.client
		Object.defineProperty(base, 'hasSyncedPastLastReconnect', {
			value: undefined,
			configurable: true,
		})
		const b = clientBoundary(net.client)
		try {
			await expect(b.query!(query, {})).rejects.toBeInstanceOf(LocalClientError)
			await expect(b.query!(query, {})).rejects.toThrow('unsupported for fresh reads')
			let value: unknown
			const release =
				'onUpdate' in b
					? b.onUpdate(query, {}, (rows) => {
							value = rows
						})
					: () => {}
			await expect.poll(() => value).toEqual([{ _id: 'cached' }])
			release()
		} finally {
			stop()
			await net.client.close()
		}
	})
}

test('close disposes ordinary subscriptions once and forwards every native close', () => {
	let active = 0,
		failures = 0,
		closes = 0
	const client: KitClient & { close(): void } = {
		watchQuery: () => ({
			onUpdate: () => {
				active++
				return () => {
					active--
				}
			},
			localQueryResult: () => undefined,
			journal: () => undefined,
		}),
		close() {
			closes++
		},
	}
	const b = clientBoundary(client)
	const stop =
		'onUpdate' in b
			? b.onUpdate(
					query,
					{},
					() => {},
					() => {
						failures++
					},
				)
			: () => {}
	client.close()
	client.close()
	expect({ active, failures, closes }).toEqual({ active: 0, failures: 1, closes: 2 })
	stop()
	expect(active).toBe(0)
})

for (const [sdk, kinds] of [
	['simple', ['node']],
	['react', ['indexeddb']],
] as const)
	test.each(kinds)(
		`${sdk} %s unsupported evidence cannot save, clear refusals or retire foreign writes`,
		async (kind) => {
			const fixture = await testStorage(kind),
				net = nativeClient(sdk)
			const mutation = makeFunctionReference<'mutation', {}, null>('rows:write')
			const stop =
				'watchQuery' in net.client
					? net.client.watchQuery(query, {}).onUpdate(() => {})
					: net.client.onUpdate(query, {}, () => {})
			net.open()
			net.client.setAuth(
				async () => 'initial-token',
				() => {},
			)
			await wait()
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'landed' }])
			await wait()
			const base = 'watchQuery' in net.client ? sdkInternals(net.client) : net.client.client
			Object.defineProperty(base, 'hasSyncedPastLastReconnect', {
				value: undefined,
				configurable: true,
			})
			const sent: DeliveryWrite = {
				id: 'sent',
				name: 'rows:write',
				args: '{}',
				fingerprint: 'rows\nwrite\nrows:write',
				createdAt: 1,
				collectionId: 'rows',
				targets: ['rows'],
				delivery: 'sent',
				sentBy: 'foreign-owner',
			}
			await fixture.store.outbox!('unsupported', (state) => {
				state.entries.push(sent)
			})
			const refusal = refusalIdentity('refused-unsupported', 'rows:identity', {})
			await fixture.store.mark('refused-unsupported', refusal)
			const rows = kitCollection({
				id: 'rows',
				scope: 'unsupported',
				adapter: fixture.store,
				client: net.client,
				query,
				mutations: {
					write: {
						mutation,
						landed: (_args, result) => result.some((row) => row._id === 'landed'),
					},
				},
			})
			const refused = kitCollection({
				id: 'refused',
				scope: 'refused-unsupported',
				adapter: fixture.store,
				client: net.client,
				query,
			})
			try {
				void rows.preload().catch(() => {})
				void refused.preload().catch(() => {})
				await expect.poll(() => rows.utils.getWriteState().pending.length).toBe(1)
				// Non-fresh scopes cannot publish native cache without supported evidence.
				expect(rows.toArray).toEqual([])
				expect(rows.utils.getState().status).not.toBe('live')
				await expect(rows.utils.refresh()).rejects.toThrow('unsupported for fresh reads')
				expect(await fixture.store.entries('unsupported')).toEqual([])
				expect(await fixture.store.outbox!('unsupported', (state) => state.entries.length)).toBe(1)
				expect(await fixture.store.pending('refused-unsupported')).toContain(refusal)
				expect(await fixture.store.entries('refused-unsupported')).toEqual([])
				expect(refused.toArray).toEqual([])
				expect(net.mutations()).toHaveLength(0)
			} finally {
				await rows.utils.close()
				await refused.utils.close()
				stop()
				await net.client.close()
				await fixture.cleanup()
			}
		},
	)

for (const method of [
	'hasSyncedPastLastReconnect',
	'addOnTransitionHandler',
	'remoteQueryResults',
	'queryId',
] as const)
	test(`changed ${method} is guarded during native boundary construction`, async () => {
		const net = nativeClient('react')
		if (!('watchQuery' in net.client)) throw new Error('Expected React SDK')
		const stop = net.client.watchQuery(query, {}).onUpdate(() => {})
		net.open()
		net.client.setAuth(
			async () => 'initial-token',
			() => {},
		)
		await wait()
		net.transition(net.adds()[0]!.queryId, 'success', [])
		const base = sdkInternals(net.client)
		// The probe deliberately simulates renamed private SDK methods.
		const target =
			method === 'remoteQueryResults'
				? base.remoteQuerySet
				: method === 'queryId'
					? base.state
					: base
		Object.defineProperty(target, method, { value: 1, configurable: true })
		try {
			await expect(clientBoundary(net.client).query!(query, {})).rejects.toThrow(
				'unsupported for fresh reads',
			)
		} finally {
			stop()
			await net.client.close()
		}
	})
