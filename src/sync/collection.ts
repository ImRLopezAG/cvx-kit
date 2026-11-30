import { createCollection, whenSyncAccepted, type Collection, type UtilsRecord } from '@tanstack/db'
import type { ConvexClient } from 'convex/browser'
import type { ConvexReactClient } from 'convex/react'
import {
	getFunctionName,
	type FunctionReference,
	type FunctionArgs,
	type FunctionReturnType,
	type DefaultFunctionArgs,
	type PaginationResult,
} from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import { createMemoryPersistence, type SyncPersistence } from './persistence'
import { durabilityLedger } from './ledger'
import { retainedStore, type SyncRetention } from './retention'
import {
	refusalFence,
	refusalIdentity,
	refusalForStorage,
	isRefusalMarker,
	authorizationRefusal,
} from './refusal'
import { validInvalidation, type SyncInvalidationChannel } from './channel'
import { observableSnapshot } from './observable'

type Key = string | number
type Query = FunctionReference<'query'>
export type KitClient = (Pick<ConvexClient, 'onUpdate'> | Pick<ConvexReactClient, 'watchQuery'>) &
	Partial<
		Pick<ConvexClient, 'query' | 'mutation' | 'connectionState' | 'subscribeToConnectionState'>
	>
export type KitState = Readonly<{
	status: 'loading' | 'historical' | 'live' | 'stale' | 'error' | 'closed'
	error?: unknown
	persistenceError?: unknown
	hasMore: boolean
}>
export interface KitUtils extends UtilsRecord {
	getState(): KitState
	subscribeState(listener: () => void): () => void
	awaitSync(): Promise<void>
	refresh(): Promise<void>
	retryPersistence(): Promise<void>
	purge(): Promise<void>
	close(): Promise<void>
}
type Row<Q extends Query> =
	NonNullable<FunctionReturnType<Q>> extends PaginationResult<infer R>
		? R
		: NonNullable<FunctionReturnType<Q>> extends readonly (infer R)[]
			? R
			: NonNullable<FunctionReturnType<Q>>
type CallerArgs<Q extends Query> = Omit<FunctionArgs<Q>, 'paginationOpts'>
type ArgsOption<Q extends Query> =
	{} extends CallerArgs<Q>
		? { args?: CallerArgs<Q> | (() => CallerArgs<Q>) }
		: { args: CallerArgs<Q> | (() => CallerArgs<Q>) }
export type KitOptions = {
	client: KitClient
	scope: string
	adapter?: SyncPersistence
	retention?: Partial<SyncRetention>
	channel?: SyncInvalidationChannel
}
export type KitCollectionOptions<Q extends Query> = KitOptions &
	ArgsOption<Q> & {
		id: string
		query: Q
		getKey?: (row: Row<Q>) => Key
		pageSize?: FunctionArgs<Q> extends { paginationOpts: object } ? number : never
	}
export type KitCollection<R extends object> = Collection<R, Key, KitUtils, never> & {
	singleResult?: never
	loadMore(): Promise<void>
}

export const memoryAdapter = createMemoryPersistence
const defaultAdapter = memoryAdapter()
const sessions = new WeakMap<object, WeakMap<object, Map<string, ReturnType<typeof session>>>>()
function shared(options: KitOptions) {
	const adapter = options.adapter ?? defaultAdapter
	let clients = sessions.get(adapter)
	if (!clients) sessions.set(adapter, (clients = new WeakMap()))
	let scopes = clients.get(options.client)
	if (!scopes) clients.set(options.client, (scopes = new Map()))
	let current = scopes.get(options.scope)
	if (!current || current.closed) {
		current = session({ ...options, adapter })
		scopes.set(options.scope, current)
	}
	return current
}
function session(options: KitOptions & { adapter: SyncPersistence }) {
	const { adapter, scope, client } = options
	const ledger = durabilityLedger(),
		origin = crypto.randomUUID()
	const channel = options.channel ?? adapter.channel
	let closed = false,
		writes = Promise.resolve()
	const sources = new Set<{
		refusal: string
		key: string
		stop(error: unknown): void
		evict(): void
		connection(): void
		notify(): void
	}>()
	function broadcast(identity: string | null, kind: 'invalidate' | 'evict' = 'invalidate') {
		channel?.publish({ scope, identity, kind, origin })
	}
	const store = retainedStore(adapter, scope, options.retention ?? {}, Date.now, (key, kind) => {
		if (kind === 'evict') for (const s of sources) if (s.key === key) s.evict()
		broadcast(key, kind)
	})
	const fence = refusalFence(() =>
		ledger.run('fence-load', 'load', undefined, () => adapter.pending(scope)),
	)
	void ledger.run('store-load', 'load', undefined, () => store.flush())
	const acks = new Map<string, { allows(): boolean; complete(): Promise<void> }>()
	function enqueue<T>(
		id: string,
		kind: Parameters<typeof ledger.run>[1],
		action: () => Promise<T>,
	) {
		const next = ledger.run(id, kind, undefined, () => writes.then(action))
		writes = next.then(
			() => {},
			() => {},
		)
		return next
	}
	function deny(identity: string, error: unknown, publish = true) {
		fence.deny(identity)
		const marking = ledger.run('mark:' + identity, 'invalidation', undefined, () =>
			store.mark([identity], false),
		)
		for (const s of sources) if (s.refusal === identity) s.stop(error)
		if (publish) broadcast(identity)
		void enqueue('refuse:' + identity, 'invalidation', () =>
			store.finishRefusal(identity, marking),
		).catch(() => {})
	}
	const unpeer = channel?.subscribe((message) => {
		if (!validInvalidation(message, scope) || message.origin === origin) return
		if (message.kind === 'evict') {
			for (const s of sources) if (s.key === message.identity) s.evict()
			return
		}
		if (message.identity === null) {
			void purge(false).catch(() => {})
			return
		}
		const identity = isRefusalMarker(message.identity)
			? message.identity
			: refusalForStorage(message.identity)
		if (identity) deny(identity, new Error('Access refused by a peer'), false)
	})
	const unconnection = client.subscribeToConnectionState?.(() => {
		for (const source of sources) source.connection()
	})
	ledger.subscribe(() => {
		for (const source of sources) source.notify()
	})
	async function purge(publish = true) {
		for (const s of sources) s.stop(new Error('Collection scope purged'))
		const marking = ledger.run('purge-mark', 'purge', undefined, () => store.mark([null], false))
		if (publish) broadcast(null)
		await enqueue('purge', 'purge', async () => {
			await marking
			await store.purge(false)
			fence.clear()
			acks.clear()
		})
	}
	return {
		get closed() {
			return closed
		},
		sources,
		ledger,
		store,
		fence,
		deny,
		enqueue,
		online: () => client.connectionState?.().isWebSocketConnected ?? true,
		grant(permit: ReturnType<typeof fence.acquire>) {
			const needed = fence.has(permit.key) || !fence.loaded || store.needsGrant(permit.key)
			if (!permit.grant()) return false
			if (needed) {
				const ack = { allows: permit.allows, complete: store.grantAcknowledgement(permit.key) }
				acks.set(permit.key, ack)
				void enqueue('ack:' + permit.key, 'ack', async () => {
					await store.flush()
					await store.prepareGrant(permit.key)
					if (ack.allows()) await ack.complete()
					if (acks.get(permit.key) === ack) acks.delete(permit.key)
				}).catch(() => {})
			}
			return true
		},
		purge,
		async retry() {
			const through = ledger.checkpoint()
			await ledger.run('retry', 'retry', undefined, async () => {
				await store.retry()
				await fence.retry()
				for (const [key, ack] of acks) {
					if (ack.allows()) {
						await store.prepareGrant(key)
						await ack.complete()
					}
					acks.delete(key)
				}
			})
			ledger.recovered(through)
		},
		async close() {
			if (!closed) {
				closed = true
				unpeer?.()
				unconnection?.()
				for (const s of sources) s.stop(new Error('Collection is closed'))
			}
			await ledger.wait()
		},
	}
}

export function kitCollection<Q extends Query>(
	options: KitCollectionOptions<Q>,
): KitCollection<Extract<Row<Q>, object>> {
	type R = Extract<Row<Q>, object>
	const runtime = shared(options),
		{ client, scope } = options
	const name = getFunctionName(options.query),
		pageSize = options.pageSize
	if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1))
		throw new Error('pageSize must be a positive safe integer')
	const args = () => (typeof options.args === 'function' ? options.args() : (options.args ?? {}))
	const initialArgs = args()
	const refusal = refusalIdentity(scope, name, initialArgs)
	const key = JSON.stringify([
		1,
		scope,
		'collection',
		name,
		options.id,
		pageSize ?? null,
		'',
		encode(initialArgs),
		true,
	])
	let permit = runtime.fence.acquire(refusal),
		status: KitState['status'] = 'loading',
		error: unknown,
		hasMore = false
	let received = false,
		stopped = false,
		evicted = false,
		lastSnapshot: string | undefined
	let stop = () => {},
		publish: (rows: R[], historical?: boolean) => void = () => {}
	let first = deferred<void>(),
		refreshEpoch = 0
	let accepted = Promise.resolve(),
		loadingMore: Promise<void> | undefined
	const pages: {
		args: DefaultFunctionArgs
		rows: R[]
		cursor: string
		done: boolean
		release(): void
	}[] = []
	const state = observableSnapshot<KitState>(() => ({
		status,
		error,
		hasMore,
		persistenceError: runtime.ledger.error(),
	}))
	const keyOf = (row: R): Key => {
		if (options.getKey) return options.getKey(row)
		if ('_id' in row && (typeof row._id === 'string' || typeof row._id === 'number')) return row._id
		throw new Error('kitCollection requires getKey for rows without _id')
	}
	const utils: KitUtils = {
		getState: state.get,
		subscribeState: state.subscribe,
		async awaitSync() {
			collection.startSyncImmediate()
			await first.promise
			if (stopped) throw error ?? new Error('Collection is closed')
			await accepted
			await runtime.ledger.wait()
			if (stopped) throw error
		},
		async refresh() {
			if (stopped) throw error
			return refresh()
		},
		retryPersistence: runtime.retry,
		purge: () => runtime.purge(),
		close: runtime.close,
	}
	const collection = createCollection<R, Key, KitUtils>({
		id: options.id + ':' + key,
		getKey: keyOf,
		utils,
		gcTime: 0,
		sync: {
			rowUpdateMode: 'full',
			sync(params) {
				if (stopped || runtime.closed) throw new Error('Collection is closed')
				first = deferred<void>()
				received = false
				let active = true
				const valid = () => active && !stopped && !runtime.closed
				publish = (rows, historical = false) => {
					if (!valid() || !permit.allows()) return
					const keys = new Set<Key>()
					for (const row of rows) {
						const k = keyOf(row)
						if (keys.has(k)) throw new Error('Duplicate collection row key')
						keys.add(k)
					}
					params.begin({ snapshot: true })
					for (const row of rows) params.write({ type: 'insert', value: row })
					status = historical ? 'historical' : runtime.online() ? 'live' : 'stale'
					error = undefined
					const result = whenSyncAccepted(params.commit())
					accepted = result === true ? Promise.resolve() : result.then(() => {})
					if (result === true) {
						params.markReady()
						state.notify()
					} else
						void result.then(() => {
							if (valid()) {
								params.markReady()
								state.notify()
							}
						})
				}
				stop = () => {
					active = false
					for (const page of pages) page.release()
					pages.length = 0
					first.reject(error ?? new Error('Collection subscription stopped'))
				}
				const epoch = refreshEpoch
				void runtime.ledger
					.run(
						'cache:' + key,
						'cache',
						[key, refusal],
						async () => {
							await runtime.fence.ready
							const bytes = await runtime.store.read(key)
							if (!bytes || !valid() || received || epoch !== refreshEpoch || !permit.allows())
								return
							try {
								const rows = decode(bytes)
								if (!Array.isArray(rows) || !rows.every(isRow))
									throw new Error('Invalid saved collection rows')
								publish(rows as R[], true)
							} catch (cause) {
								await runtime.store.remove(key, false)
								throw cause
							}
						},
						false,
					)
					.catch(() => {})
				open(initialArgs, null)
				return () => {
					stop()
					active = false
				}
			},
		},
	}) as KitCollection<R>
	function fail(cause: unknown) {
		if (authorizationRefusal(cause)) runtime.deny(refusal, cause)
		else {
			error = cause
			status = 'error'
			first.reject(cause)
			state.notify()
		}
	}
	function open(caller: DefaultFunctionArgs, cursor: string | null) {
		const input =
			pageSize === undefined
				? caller
				: { ...caller, paginationOpts: { cursor, numItems: pageSize } }
		const page = { args: input, rows: [] as R[], cursor: '', done: true, release: () => {} }
		pages.push(page)
		let active = true
		const release = subscribe(
			client,
			options.query,
			input,
			(result) => {
				if (!active || stopped || runtime.closed || result === undefined || !runtime.grant(permit))
					return
				try {
					let rows: unknown = result
					if (pageSize !== undefined) {
						if (
							!isRow(result) ||
							!Array.isArray(result.page) ||
							typeof result.continueCursor !== 'string' ||
							typeof result.isDone !== 'boolean'
						)
							throw new Error('Invalid paginated query result')
						rows = result.page
						page.cursor = result.continueCursor
						page.done = result.isDone
					} else if (!Array.isArray(result)) rows = result === null ? [] : [result]
					if (!Array.isArray(rows) || !rows.every(isRow))
						throw new Error(
							'kitCollection query must return objects, an object, null or a native page',
						)
					received = true
					page.rows = rows as R[]
					hasMore = pageSize !== undefined && !pages.at(-1)!.done
					const unique = new Map<Key, R>()
					for (const p of pages) for (const row of p.rows) unique.set(keyOf(row), row)
					const all = [...unique.values()]
					publish(all)
					first.resolve()
					const bytes = encode(all)
					if (bytes !== lastSnapshot) evicted = false
					lastSnapshot = bytes
					if (!evicted)
						void runtime
							.enqueue('cache:' + key, 'cache', async () =>
								permit.allows() && !stopped && !evicted ? runtime.store.write(key, bytes) : false,
							)
							.catch(() => {})
				} catch (cause) {
					fail(cause)
				}
			},
			(cause) => {
				if (active && !stopped) fail(cause)
			},
		)
		page.release = () => {
			active = false
			release()
		}
	}
	async function refresh() {
		collection.startSyncImmediate()
		++refreshEpoch
		first.reject(new Error('Collection refresh replaced'))
		first = deferred<void>()
		received = false
		for (const page of pages) page.release()
		pages.length = 0
		permit = runtime.fence.acquire(refusal)
		open(args(), null)
		await first.promise
		await accepted
	}
	collection.loadMore = () => {
		if (stopped) return Promise.reject(error)
		return (loadingMore ??= (async () => {
			await utils.awaitSync()
			if (!hasMore) return
			first = deferred<void>()
			open(initialArgs, pages.at(-1)!.cursor)
			await first.promise
			await accepted
		})().finally(() => {
			loadingMore = undefined
		}))
	}
	runtime.sources.add({
		refusal,
		key,
		notify: state.notify,
		evict() {
			evicted = true
		},
		connection() {
			if (status === 'live' && !runtime.online()) {
				status = 'stale'
				state.notify()
			}
		},
		stop(cause) {
			if (stopped) return
			stopped = true
			error = cause
			status = runtime.closed ? 'closed' : 'error'
			stop()
			// A refusal/purge clears the authoritative collection as well as speculative rows.
			publish = () => {}
			void collection.cleanup({ dependents: true })
			state.notify()
		},
	})
	return collection
}
export function createKit(options: KitOptions) {
	return {
		collection<Q extends Query>(input: Omit<KitCollectionOptions<Q>, keyof KitOptions>) {
			return kitCollection({ ...options, ...input } as KitCollectionOptions<Q>)
		},
		purge: () => shared(options).purge(),
		close: () => shared(options).close(),
	}
}
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
function encode(value: unknown) {
	return JSON.stringify(convexToJson(value as Value))
}
function decode(value: string) {
	return jsonToConvex(JSON.parse(value))
}
function isRow(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function subscribe(
	client: KitClient,
	ref: Query,
	args: DefaultFunctionArgs,
	receive: (result: unknown) => void,
	fail: (error: unknown) => void,
) {
	if ('onUpdate' in client) return client.onUpdate(ref, args, receive, fail)
	const watch = client.watchQuery(ref, args)
	const notify = () => {
		try {
			const value = watch.localQueryResult()
			if (value !== undefined) receive(value)
		} catch (cause) {
			fail(cause)
		}
	}
	const release = watch.onUpdate(notify)
	notify()
	return release
}
