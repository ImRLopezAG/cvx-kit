// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, memoryAdapter, type KitClient } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

const query = makeFunctionReference<'query', { id: number }, { _id: string }[]>('lazy:rows')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

for (const sdk of ['simple', 'react'] as const) {
	test(`${sdk}: five unused declarations stay idle across open and scope replacement`, async () => {
		const net = nativeClient(sdk)
		const kit = createKit({ client: net.client, scope: null, auth: false })
		const collections = Array.from({ length: 5 }, (_, id) =>
			kit.collection({ id: `rows-${id}`, query, args: { id } }),
		)
		try {
			net.open()
			await pause()
			expect(net.adds()).toHaveLength(0)
			await kit.setScope('A')
			await pause()
			expect(net.adds()).toHaveLength(0)
			await kit.setScope('B')
			await pause()
			expect(net.adds()).toHaveLength(0)
			// Snapshot reads intentionally do not preload, matching TanStack DB.
			for (const rows of collections) {
				expect(rows.size).toBe(0)
				expect(rows.toArray).toEqual([])
			}
			expect(net.adds()).toHaveLength(0)
			const loading = collections[0]!.preload()
			expect(net.adds()).toHaveLength(1)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'used' }])
			await loading
			await collections[0]!.utils.awaitSync()
			expect(collections[0]!.toArray.map((row) => row._id)).toEqual(['used'])
			expect(net.adds()).toHaveLength(1)
			await kit.setScope('C')
			// A live native query is retained across the scope handoff.
			expect(net.adds()).toHaveLength(1)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'new-scope' }])
			await collections[0]!.utils.awaitSync()
			expect(collections[0]!.toArray.map((row) => row._id)).toEqual(['new-scope'])
		} finally {
			await kit.close()
			if ('close' in net.client) await net.client.close()
		}
	})

	test(`${sdk}: confirmation reopens only the used declaration`, async () => {
		const net = nativeClient(sdk),
			adapter = memoryAdapter()
		await adapter.write(
			'A',
			JSON.stringify([1, 'A', 'collection', 'lazy:rows', 'rows-0', null, '', '{"id":0}', true]),
			'[{"_id":"saved"}]',
		)
		const confirmations: boolean[] = []
		const kit = createKit({
			client: net.client,
			scope: 'A',
			adapter,
			beforeScope: async (_scope, { confirmed }) => {
				confirmations.push(confirmed)
			},
		})
		const collections = Array.from({ length: 5 }, (_, id) =>
			kit.collection({ id: `rows-${id}`, query, args: { id } }),
		)
		try {
			await collections[0]!.preload()
			net.open()
			await pause()
			net.client.setAuth(
				async () => 'token',
				() => {},
			)
			await pause()
			expect(net.adds()).toHaveLength(1)
			net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'live' }])
			await expect.poll(() => confirmations.includes(true)).toBe(true)
			await kit.setScope('A')
			await collections[0]!.utils.awaitSync()
			expect(collections[0]!.toArray.map((row) => row._id)).toEqual(['live'])
			expect(net.adds()).toHaveLength(1)
			expect(net.removes()).toHaveLength(0)
			for (const rows of collections.slice(1)) expect(rows.status).toBe('idle')
		} finally {
			await kit.close()
			if ('close' in net.client) await net.client.close()
		}
	})

	for (const owner of [sdk === 'simple' ? 'standalone' : 'kit'] as const)
		test(`${sdk}: ${owner} unsubscribe uses configured GC and can reactivate`, async () => {
			const net = nativeClient(sdk)
			const kit = createKit({ client: net.client, scope: 'gc', auth: false })
			const declaration = { id: 'rows', query, args: { id: 0 }, gcTime: 10 }
			const rows =
				owner === 'kit'
					? kit.collection(declaration)
					: kitCollection({
							client: net.client,
							scope: 'gc',
							auth: false,
							...declaration,
						})
			let subscription = rows.subscribeChanges(() => {})
			try {
				net.open()
				expect(net.adds()).toHaveLength(1)
				net.transition(net.adds()[0]!.queryId, 'success', [{ _id: 'first' }])
				await rows.utils.awaitSync()
				subscription.unsubscribe()
				await expect.poll(() => net.removes().length).toBe(1)
				if (owner === 'kit') {
					await kit.setScope('new-gc-scope')
					expect(net.adds()).toHaveLength(1)
				}
				subscription = rows.subscribeChanges(() => {})
				expect(net.adds()).toHaveLength(2)
				net.transition(net.adds()[1]!.queryId, 'success', [{ _id: 'first' }])
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row._id)).toEqual(['first'])
			} finally {
				subscription.unsubscribe()
				await rows.utils.close()
				await kit.close()
				if ('close' in net.client) await net.client.close()
			}
		})
}

type EditableRow = { _id: string; name: string }

const editableQuery = makeFunctionReference<'query', { id: number }, EditableRow[]>('lazy:editable')
const rename = makeFunctionReference<'mutation', { name: string }, null>('lazy:rename')

// The controlled transport holds replacement snapshots past the GC window, so its
// cross-target case is the strict one; each native SDK runs one target shape.
for (const [sdk, crossTarget] of [
	['simple', false],
	['react', true],
	['controlled', true],
] as const)
	test(`${sdk}: mutation reloads its GC base and known prediction targets (cross=${crossTarget})`, async () => {
		const net = sdk === 'controlled' ? controlledClient() : nativeClient(sdk)
		const adapter = memoryAdapter()
		const read = adapter.read.bind(adapter)
		let holdCache = false
		let releaseCache!: () => void
		const cacheGate = new Promise<void>((resolve) => {
			releaseCache = resolve
		})
		adapter.read = async (...args) => {
			if (holdCache) await cacheGate
			return read(...args)
		}
		const kit = createKit({ client: net.client, scope: 'mutation-gc', auth: false, adapter })
		const other = kit.collection({
			id: 'other',
			query: editableQuery,
			args: { id: 1 },
			gcTime: 200,
		})
		const rows = kit.collection({
			id: 'rows',
			query: editableQuery,
			args: { id: 0 },
			gcTime: 200,
			mutations: {
				rename: {
					mutation: rename,
					optimistic: (args, tx) => {
						tx.update('a', (row) => {
							row.name = args.name
						})
						if (crossTarget)
							tx.in(other).update('a', (row) => {
								row.name = args.name
							})
					},
				},
			},
		})
		const subscriptions = [
			rows.subscribeChanges(() => {}),
			...(crossTarget ? [other.subscribeChanges(() => {})] : []),
		]
		try {
			net.open()
			for (const add of net.adds())
				net.transition(add.queryId, 'success', [{ _id: 'a', name: 'A' }])
			await rows.utils.awaitSync()
			if (crossTarget) {
				await other.utils.awaitSync()
				// Discover the callback's cross-target while both bases are available.
				const warm = rows.mutations.rename({ name: 'warm' })
				const rejected = expect(warm).rejects.toThrow('rejected')
				await warm.stored
				await expect.poll(() => net.mutations().length).toBe(1)
				net.rejectMutation()
				await rejected
				await expect.poll(() => rows.get('a')?.name).toBe('A')
			}
			for (const sub of subscriptions) sub.unsubscribe()
			const count = crossTarget ? 2 : 1
			await expect.poll(() => net.removes().length).toBe(count)
			expect(rows.size).toBe(0)
			if (crossTarget) expect(other.size).toBe(0)
			holdCache = true
			const write = rows.mutations.rename({ name: 'B' })
			void write.catch(() => {})
			await write.stored
			await expect.poll(() => net.adds().length).toBe(count * 2)
			await pause()
			expect(rows.utils.getWriteState().predictionErrors).toEqual([])
			if (sdk === 'controlled') {
				// Slow cache and source answers must outlive the configured GC window.
				await new Promise((resolve) => setTimeout(resolve, 350))
				expect(net.removes()).toHaveLength(count)
				subscriptions.push(rows.subscribeChanges(() => {}))
				if (crossTarget) subscriptions.push(other.subscribeChanges(() => {}))
				expect(net.adds()).toHaveLength(count * 2)
				expect(rows.size).toBe(0)
				// A new base for the owner alone must not unblock a missing cross-target.
				const reactivated = net.adds().slice(count)
				net.transition(reactivated[0]!.queryId, 'success', [{ _id: 'a', name: 'fresh' }])
				if (crossTarget) {
					await pause()
					expect(rows.get('a')?.name).toBe('fresh')
					net.transition(reactivated[1]!.queryId, 'success', [{ _id: 'a', name: 'fresh' }])
				}
			}
			await expect.poll(() => rows.get('a')?.name).toBe('B')
			if (crossTarget) expect(other.get('a')?.name).toBe('B')
			expect(rows.utils.getWriteState().predictionErrors).toEqual([])
			if (sdk === 'controlled') {
				for (const sub of subscriptions) sub.unsubscribe()
				// The journal takes over retention until the native attempt settles.
				await new Promise((resolve) => setTimeout(resolve, 350))
				expect(net.removes()).toHaveLength(count)
				net.rejectMutation()
				await expect(write).rejects.toThrow('rejected')
				await expect.poll(() => net.removes().length).toBe(count * 2)
			}
		} finally {
			releaseCache()
			for (const sub of subscriptions) sub.unsubscribe()
			await kit.close()
			if ('close' in net.client) await net.client.close()
		}
	})

for (const cancellation of ['reject', 'discard', 'cleanup', 'close'] as const)
	test(`pending base preparation releases retention on ${cancellation}`, async () => {
		const net = controlledClient()
		const adapter = memoryAdapter()
		const read = adapter.read.bind(adapter)
		let releaseCache!: () => void
		const cacheGate = new Promise<void>((resolve) => {
			releaseCache = resolve
		})
		adapter.read = async (...args) => {
			await cacheGate
			return read(...args)
		}
		const kit = createKit({ client: net.client, scope: 'cancel-gc', auth: false, adapter })
		let predictions = 0
		const rows = kit.collection({
			id: 'rows',
			query: editableQuery,
			args: { id: 0 },
			gcTime: 200,
			mutations: {
				rename: {
					mutation: rename,
					optimistic: () => {
						predictions++
					},
				},
			},
		})
		try {
			const write = rows.mutations.rename({ name: 'B' })
			void write.catch(() => {})
			await write.stored
			await expect.poll(() => net.mutations().length).toBe(1)
			let settled = false
			const flushing = rows.utils.flushWrites().then(
				() => {
					settled = true
				},
				() => {
					settled = true
				},
			)
			if (cancellation === 'reject') net.rejectMutation()
			else if (cancellation === 'discard')
				await rows.utils.discardWrite(rows.utils.getWriteState().pending[0]!.id)
			else if (cancellation === 'cleanup') await rows.cleanup()
			else await kit.close()
			await expect.poll(() => settled).toBe(true)
			await flushing
			await expect.poll(() => net.removes().length).toBe(1)
			expect(predictions).toBe(0)
			// Finishing the old cache read must not revive the cancelled activation.
			releaseCache()
			await pause()
			expect(predictions).toBe(0)
		} finally {
			releaseCache()
			await kit.close()
		}
	})

// Unlike the native SDK's immediate cached replay, this transport holds every
// replacement snapshot so readiness cannot pass on a retired lifetime's promise.
function controlledClient() {
	const adds: { queryId: number }[] = []
	const removes: number[] = []
	const mutations: number[] = []
	const receivers = new Map<number, (rows: EditableRow[]) => void>()
	let rejectMutation!: (cause: Error) => void
	const client: KitClient = {
		onUpdate(_ref, _args, receive) {
			const queryId = adds.length
			adds.push({ queryId })
			receivers.set(queryId, receive)
			const off = () => {
				removes.push(queryId)
				receivers.delete(queryId)
			}
			return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
		},
		connectionState: () => ({ isWebSocketConnected: true }),
		// SAFETY: this fixture only invokes the declared null-result rename mutation.
		mutation: (() => {
			mutations.push(mutations.length)
			return new Promise<null>((_resolve, reject) => {
				rejectMutation = reject
			})
		}) as NonNullable<KitClient['mutation']>,
	}
	return {
		client,
		open() {},
		adds: () => adds,
		removes: () => removes,
		mutations: () => mutations,
		rejectMutation: () => rejectMutation(new Error('rejected')),
		transition: (queryId: number, _outcome: 'success' | 'failure', rows: EditableRow[]) =>
			receivers.get(queryId)?.(rows),
	}
}
