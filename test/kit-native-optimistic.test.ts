// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { ConvexProvider, useMutation } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, createKit } from '../src/sync'
import { refusalIdentity } from '../src/sync/refusal'
import { clientBoundary, LocalClientError } from '../src/sync/client'
import type { DeliveryWrite } from '../src/sync/delivery'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.
import { testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('rows:optimistic')
const mutation = makeFunctionReference<'mutation', {}, null>('rows:write')

test('close inside nested optimistic dispatch cancels tentative positive evidence', async () => {
	const net = nativeClient('react')
	if (!('watchQuery' in net.client)) throw new Error('Expected React client')
	const boundary = clientBoundary(net.client, false)
	const other = makeFunctionReference<'query', {}, number>('other:close-reentrant')
	const stop = 'onUpdate' in boundary ? boundary.onUpdate(query, {}, () => {}) : () => {}
	let armed = false,
		closeArmed = false
	const stopOther = net.client.watchQuery(other, {}).onUpdate(() => {
		if (!armed) return
		armed = false
		void net.client
			.mutation(
				mutation,
				{},
				{
					optimisticUpdate(store) {
						store.setQuery(query, {}, [{ _id: 'local-only' }])
					},
				},
			)
			.catch(() => {})
	})
	let stopClose = () => {}
	try {
		net.open()
		const [id, otherId] = net.adds().map((add) => add.queryId)
		net.transition(id!, 'success', [])
		net.transition(otherId!, 'success', 0)
		net.disconnect()
		const answer = boundary.query!(query, {}).catch((error) => error)
		stopClose = net.client.watchQuery(query, {}).onUpdate(() => {
			if (closeArmed) {
				closeArmed = false
				void net.client.close()
			}
		})
		await net.reconnect()
		armed = closeArmed = true
		net.transition(otherId!, 'success', 1)
		expect(await answer).toBeInstanceOf(LocalClientError)
	} finally {
		stop()
		stopOther()
		stopClose()
		await net.client.close()
	}
})

test('a reentrant optimistic callback cannot borrow its enclosing server transition evidence', async () => {
	const net = nativeClient('react')
	if (!('watchQuery' in net.client)) throw new Error('Expected React client')
	const boundary = clientBoundary(net.client, false)
	const other = makeFunctionReference<'query', {}, number>('other:reentrant')
	const stop = 'onUpdate' in boundary ? boundary.onUpdate(query, {}, () => {}) : () => {}
	let armed = false
	const stopOther = net.client.watchQuery(other, {}).onUpdate(() => {
		if (!armed) return
		armed = false
		void net.client
			.mutation(
				mutation,
				{},
				{
					optimisticUpdate(store) {
						store.setQuery(query, {}, [{ _id: 'local-only' }])
					},
				},
			)
			.catch(() => {})
	})
	try {
		net.open()
		const [id, otherId] = net.adds().map((add) => add.queryId)
		net.transition(id!, 'success', [])
		net.transition(otherId!, 'success', 0)
		net.disconnect()
		let settled = false
		const read = boundary.query!(query, {}).then((value) => {
			settled = true
			return value
		})
		await net.reconnect()
		armed = true
		net.transition(otherId!, 'success', 1)
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(settled).toBe(false)
		net.rejectMutation()
		net.transition(id!, 'success', [])
		expect(await read).toEqual([])
	} finally {
		stop()
		stopOther()
		await net.client.close()
	}
})

// Snapshot deferral is the kit's decision; the adapters only store what it writes.
test.each(['indexeddb'] as const)(
	'%s deferred server snapshot saves when an unrelated mutation settles',
	async (kind) => {
		const fixture = await testStorage(kind)
		const net = nativeClient('react')
		const scope = 'deferred-server'
		const rows = kitCollection({
			auth: false,
			id: 'rows',
			scope,
			adapter: fixture.store,
			client: net.client,
			query,
		})
		const saved = async () =>
			JSON.stringify(
				await Promise.all(
					(await fixture.store.entries(scope)).map((entry) => fixture.store.read(scope, entry.key)),
				),
			)
		try {
			void rows.preload().catch(() => {})
			net.open()
			const id = net.adds()[0]!.queryId
			net.transition(id, 'success', [])
			await rows.utils.awaitSync()
			void net.client.mutation(mutation, {}).catch(() => {})
			net.transition(id, 'success', [{ _id: 'during-mutation' }])
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(await saved()).not.toContain('during-mutation')
			net.rejectMutation()
			await expect.poll(saved).toContain('during-mutation')
		} finally {
			await rows.utils.close()
			await net.client.close()
			await fixture.cleanup()
		}
	},
)

for (const [sdk, fresh, kinds] of [
	['simple', true, ['memory']],
	['react', false, ['node']],
] as const)
	test.each(kinds)(
		`${sdk} ${fresh ? 'fresh' : 'replacement'} %s shared native optimistic updates run but cannot retire uncertain commands or enter snapshots in flight`,
		async (kind) => {
			const fixture = await testStorage(kind)
			const net = nativeClient(sdk)
			const scope = 'optimistic-evidence'
			const saved = async () =>
				JSON.stringify(
					await Promise.all(
						(await fixture.store.entries(scope)).map((entry) =>
							fixture.store.read(scope, entry.key),
						),
					),
				)
			const sent: DeliveryWrite = {
				id: 'sent',
				name: 'rows:write',
				args: '{}',
				fingerprint: 'rows\nwrite\nrows:write',
				createdAt: 1,
				collectionId: 'rows',
				targets: ['rows'],
				delivery: 'sent',
				sentBy: 'previous',
			}
			await fixture.store.outbox!(scope, (state) => {
				state.entries.push(sent)
			})
			const kit = createKit({
				auth: false,
				client: net.client,
				adapter: fixture.store,
				scope: fresh ? scope : 'bootstrap',
			})
			const rows = kit.collection({
				id: 'rows',
				query,
				mutations: {
					write: {
						mutation,
						landed: (_args, result) => result.some((row) => row._id === 'landed'),
					},
				},
			})
			try {
				void rows.preload().catch(() => {})
				net.open()
				const id = net.adds()[0]!.queryId
				net.transition(id, 'success', [])
				await rows.utils.awaitSync()
				if (!fresh) {
					await kit.setScope(scope)
					await rows.utils.awaitSync()
				}
				await expect
					.poll(
						() =>
							rows.utils.getWriteState().pending.filter((entry) => entry.status === 'uncertain')
								.length,
					)
					.toBe(1)
				const nativeMutation = net.client.mutation
				void net.client
					.mutation(
						mutation,
						{},
						{
							optimisticUpdate(store) {
								store.setQuery(query, {}, [{ _id: 'landed' }])
							},
						},
					)
					.catch(() => {})
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect(net.client.mutation).toBe(nativeMutation)
				expect(rows.toArray.map((row) => row._id)).toEqual(['landed'])
				expect(await fixture.store.outbox!(scope, (state) => state.entries.length)).toBe(1)
				expect(net.mutations()).toHaveLength(1)
				expect(await saved()).not.toContain('landed')
				net.rejectMutation()
				await expect.poll(() => rows.toArray).toEqual([])
				net.transition(id, 'success', [{ _id: 'settled' }])
				await expect.poll(saved).toContain('settled')
				net.transition(id, 'success', [{ _id: 'landed' }])
				await rows.utils.refresh()
				expect(rows.utils.getWriteState().pendingCount).toBe(1)
				expect(net.mutations()).toHaveLength(1)
			} finally {
				await kit.close()
				await net.client.close()
				await fixture.cleanup()
			}
		},
	)

test('unrelated native optimistic query works on the same React client without replacing mutation', async () => {
	const net = nativeClient('react')
	const nativeMutation = net.client.mutation
	if (!('watchQuery' in net.client)) throw new Error('Expected React client')
	const other = makeFunctionReference<'query', {}, { _id: string }[]>('other:list')
	const otherWatch = 'watchQuery' in net.client ? net.client.watchQuery(other, {}) : undefined
	const release = otherWatch!.onUpdate(() => {})
	let mutate = (_args: {}) => Promise.resolve(null)
	function ExistingScreen() {
		mutate = useMutation(mutation).withOptimisticUpdate((store) =>
			store.setQuery(other, {}, [{ _id: 'other-local' }]),
		)
		return null
	}
	renderToString(
		createElement(ConvexProvider, { client: net.client }, createElement(ExistingScreen)),
	)
	const rows = kitCollection({
		auth: false,
		id: 'rows',
		scope: 'shared',
		client: net.client,
		query,
	})
	try {
		void rows.preload().catch(() => {})
		net.open()
		for (const add of net.adds()) net.transition(add.queryId, 'success', [])
		await rows.utils.awaitSync()
		expect(net.client.mutation).toBe(nativeMutation)
		void mutate({}).catch(() => {})
		expect(otherWatch!.localQueryResult()).toEqual([{ _id: 'other-local' }])
		expect(rows.toArray).toEqual([])
		expect(net.mutations()).toHaveLength(1)
		net.rejectMutation()
	} finally {
		release()
		await rows.utils.close()
		await net.client.close()
	}
})

test('a React optimistic value cannot satisfy a one-shot while the native mutation is in flight', async () => {
	const net = nativeClient('react')
	const boundary = clientBoundary(net.client, false)
	const release = 'onUpdate' in boundary ? boundary.onUpdate(query, {}, () => {}) : () => {}
	try {
		net.open()
		net.transition(net.adds()[0]!.queryId, 'success', [])
		void net.client
			.mutation(
				mutation,
				{},
				{
					optimisticUpdate(store) {
						store.setQuery(query, {}, [{ _id: 'local' }])
					},
				},
			)
			.catch(() => {})
		type ReadAnswer = { value?: { _id: string }[] }
		const answer: ReadAnswer = {}
		const read = boundary.query!(query, {}).then((value) => {
			answer.value = value
		})
		await new Promise((r) => setTimeout(r, 5))
		expect(answer.value).toBeUndefined()
		net.rejectMutation()
		await read
		expect(answer.value).toEqual([])
	} finally {
		release()
		await net.client.close()
	}
})

test.each(['indexeddb', 'expo'] as const)(
	'%s native overlay cannot acknowledge a saved refusal',
	async (kind) => {
		const fixture = await testStorage(kind)
		const net = nativeClient('react')
		if (!('watchQuery' in net.client)) throw new Error('Expected React client')
		const scope = 'refused-overlay'
		const identity = refusalIdentity(scope, 'rows:optimistic', {})
		await fixture.store.mark(scope, identity)
		const watch = net.client.watchQuery(query, {})
		const release = watch.onUpdate(() => {})
		net.open()
		net.transition(net.adds()[0]!.queryId, 'success', [])
		void net.client
			.mutation(
				mutation,
				{},
				{
					optimisticUpdate(store) {
						store.setQuery(query, {}, [{ _id: 'local' }])
					},
				},
			)
			.catch(() => {})
		const rows = kitCollection({
			auth: false,
			id: 'rows',
			scope,
			adapter: fixture.store,
			client: net.client,
			query,
		})
		try {
			void rows.preload().catch(() => {})
			await new Promise((r) => setTimeout(r, 10))
			expect(await fixture.store.pending(scope)).toContain(identity)
			expect(rows.toArray).toEqual([])
			net.rejectMutation()
			await expect(rows.utils.awaitSync()).rejects.toThrow()
			expect(rows.toArray).toEqual([])
			expect(await fixture.store.pending(scope)).toContain(identity)
			net.transition(net.adds()[0]!.queryId, 'success', [])
			await rows.utils.awaitSync()
			expect(await fixture.store.pending(scope)).not.toContain(identity)
		} finally {
			release()
			await rows.utils.close()
			await net.client.close()
			await fixture.cleanup()
		}
	},
)

test('an unrelated server transition cannot lend evidence to a synchronous optimistic callback', async () => {
	const net = nativeClient('react')
	const boundary = clientBoundary(net.client, false)
	const other = makeFunctionReference<'query', {}, null>('other:evidence')
	const stopRows = 'onUpdate' in boundary ? boundary.onUpdate(query, {}, () => {}) : () => {}
	const stopOther = 'onUpdate' in boundary ? boundary.onUpdate(other, {}, () => {}) : () => {}
	try {
		net.open()
		const [rowsId, otherId] = net.adds().map((add) => add.queryId)
		net.transition(rowsId!, 'success', [])
		net.transition(otherId!, 'success', null)
		net.disconnect()
		let settled = false
		const read = boundary.query!(query, {}).then((value) => {
			settled = true
			return value
		})
		await net.reconnect()
		net.transition(otherId!, 'success', null)
		void net.client
			.mutation(
				mutation,
				{},
				{
					optimisticUpdate(store) {
						store.setQuery(query, {}, [{ _id: 'local' }])
					},
				},
			)
			.catch(() => {})
		await new Promise((r) => setTimeout(r, 5))
		expect(settled).toBe(false)
		net.rejectMutation()
		net.transition(rowsId!, 'success', [])
		expect(await read).toEqual([])
	} finally {
		stopRows()
		stopOther()
		await net.client.close()
	}
})
