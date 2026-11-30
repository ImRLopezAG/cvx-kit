/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Convex callbacks, stored JSON and function-or-args options are parsed at this I/O boundary. */
import { deliveryQueue, type KitWriteState, type UncertainWrite, decodeArgs } from './delivery'
import { optimisticWrites, type SyncOptimisticEditor } from './journal'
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
import { memoryAdapter as createMemoryAdapter, type SyncPersistence } from './persistence'
import { durabilityLedger } from './ledger'
import { retainedStore, type SyncRetention } from './retention'
import {
	refusalFence,
	refusalIdentity,
	refusalForStorage,
	isRefusalMarker,
	authorizationRefusal,
	queryRefusal,
} from './refusal'
import { validInvalidation, type SyncInvalidationChannel } from './channel'
import { observableSnapshot } from './observable'

type Key = string | number
type Query = FunctionReference<'query'>
type Mutation = FunctionReference<'mutation'>
type MutationRefs = Record<string, Mutation>
type QueryRefs = Record<string, Query>
export interface KitEditor<R extends object> {
	insert(row: R): void
	update(key: Key, change: (draft: R) => void): void
	delete(key: Key): void
	localId(): R extends { _id: infer I } ? I : string
	in<T extends object>(collection: KitCollection<T>): KitEditor<T>
}
export type KitMutationOptions<F extends Mutation, R extends object> = {
	mutation: F
	optimistic?: (args: FunctionArgs<F>, tx: KitEditor<R>) => void
	landed?: (args: FunctionArgs<F>, rows: readonly R[]) => boolean
}
type Functions<M extends Record<string, FunctionReference<'query' | 'mutation'>>> = {
	[K in keyof M]: (
		...args: {} extends FunctionArgs<M[K]>
			? [args?: FunctionArgs<M[K]>]
			: [args: FunctionArgs<M[K]>]
	) => Promise<FunctionReturnType<M[K]>>
}

export type KitClient = (Pick<ConvexClient, 'onUpdate'> | Pick<ConvexReactClient, 'watchQuery'>) &
	Partial<Pick<ConvexClient, 'query' | 'mutation' | 'subscribeToConnectionState'>> & {
		connectionState?(): { isWebSocketConnected: boolean }
	}
export type KitState = Readonly<{
	status: 'loading' | 'historical' | 'live' | 'stale' | 'error' | 'closed'
	error?: unknown
	persistenceError?: unknown
	hasMore: boolean
}>
export interface KitUtils extends UtilsRecord {
	getState: () => KitState
	subscribeState: (listener: () => void) => () => void
	awaitSync: () => Promise<void>
	refresh: () => Promise<void>
	retryPersistence: () => Promise<void>
	purge: () => Promise<void>
	close: () => Promise<void>
	getWriteState: () => KitWriteState
	subscribeWrites: (listener: () => void) => () => void
	flushWrites: () => Promise<void>
	resumeWrites: () => Promise<void>
	retryWrite: (id: string) => Promise<void>
	discardWrite: (id: string) => Promise<void>
	getRowKey: (row: { _id: string }) => string
}
type Row<Q extends Query> =
	NonNullable<FunctionReturnType<Q>> extends PaginationResult<infer R>
		? R
		: NonNullable<FunctionReturnType<Q>> extends readonly (infer R)[]
			? R
			: NonNullable<FunctionReturnType<Q>>
type CallerArgs<Q extends Query> = Omit<FunctionArgs<Q>, 'paginationOpts'> & {
	paginationOpts?: never
}
type ArgsOption<Q extends Query> =
	{} extends CallerArgs<Q>
		? { args?: CallerArgs<Q> | (() => CallerArgs<Q>) }
		: { args: CallerArgs<Q> | (() => CallerArgs<Q>) }
export type KitOptions = {
	client: KitClient
	scope: string
	/** Undefined uses fail-closed server-error classification; returning false keeps saved rows. */
	isRefusal?: (error: unknown) => boolean | undefined
	/** All declared mutations use the server wrapper; sent writes can then be safely resent. */
	serverLedger?: boolean
	adapter?: SyncPersistence
	retention?: Partial<SyncRetention>
	channel?: SyncInvalidationChannel
	onUncertain?: (
		write: UncertainWrite,
	) => void | 'retry' | 'discard' | Promise<void | 'retry' | 'discard'>
	writes?: { maxEntries?: number; maxBytes?: number; retryMs?: number }
}
export type KitCollectionOptions<
	Q extends Query,
	M extends MutationRefs = {},
	P extends QueryRefs = {},
> = KitOptions &
	ArgsOption<Q> & {
		id: string
		query: Q
		mutations?: { [K in keyof M]: M[K] | KitMutationOptions<M[K], Extract<Row<Q>, object>> }
		queries?: P
		getKey?: (row: Row<Q>) => Key
	} & (FunctionArgs<Q> extends { paginationOpts: object }
		? { pageSize: number }
		: { pageSize?: never })
export type KitCollection<
	R extends object,
	M extends MutationRefs = {},
	P extends QueryRefs = {},
> = Collection<R, Key, KitUtils, never> & {
	mutations: Functions<M>
	queries: Functions<P>
	singleResult?: never
	loadMore(): Promise<void>
}

export const memoryAdapter = createMemoryAdapter
const defaultAdapters = new WeakMap<object, SyncPersistence>()
const freshReaders = new WeakMap<object, () => Promise<object[]>>()
const sessions = new WeakMap<object, WeakMap<object, Map<string, ReturnType<typeof session>>>>()

export function kitCollection<
	Q extends Query,
	M extends MutationRefs = {},
	P extends QueryRefs = {},
>(options: KitCollectionOptions<Q, M, P>): KitCollection<Extract<Row<Q>, object>, M, P> {
	type R = Extract<Row<Q>, object>
	const runtime = shared(options),
		{ client, scope } = options
	const name = getFunctionName(options.query),
		pageSize = options.pageSize
	if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1))
		throw new Error('pageSize must be a positive safe integer')
	let requestedItems: number | undefined = pageSize
	const args = () => (typeof options.args === 'function' ? options.args() : (options.args ?? {}))
	let initialArgs = args()
	let refusal = refusalIdentity(scope, name, initialArgs)
	let key = JSON.stringify([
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
	let clear = () => {}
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
		accept(result: unknown): void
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
		getWriteState: runtime.queue.state,
		subscribeWrites: runtime.queue.subscribe,
		flushWrites: runtime.queue.flush,
		resumeWrites: runtime.queue.resume,
		retryWrite: runtime.queue.retryWrite,
		discardWrite: runtime.queue.discardWrite,
		getRowKey: (row) => runtime.rowKeys.get(row._id) ?? row._id,
	}
	// SAFETY: mutations, queries and loadMore are assigned before this real collection is returned.
	const collection = createCollection<R, Key, KitUtils>({
		id: options.id + ':' + key,
		getKey: keyOf,
		utils,
		gcTime: Infinity,
		sync: {
			rowUpdateMode: 'full',
			sync(params) {
				if (stopped || runtime.closed) throw new Error('Collection is closed')
				first = deferred<void>()
				received = false
				let active = true
				const valid = () => active && !stopped && !runtime.closed
				clear = () => {
					params.begin()
					params.truncate({ markReady: false })
					params.commit()
					state.notify()
				}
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
					const result = whenSyncAccepted(
						runtime.journal.publish(collection, () => params.commit()),
					)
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
								// SAFETY: saved rows passed array/object checks; full app projection remains the query contract.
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
	}) as KitCollection<R, M, P>
	function fail(cause: unknown) {
		if (options.isRefusal?.(cause) ?? queryRefusal(cause)) runtime.deny(refusal, cause)
		else {
			error = cause
			status = 'stale'
			first.reject(cause)
			state.notify()
		}
	}
	function open(caller: DefaultFunctionArgs, cursor: string | null) {
		const input =
			pageSize === undefined
				? caller
				: { ...caller, paginationOpts: { cursor, numItems: requestedItems! } }
		const page = {
			args: input,
			// SAFETY: an empty array contains no incompatible query rows.
			rows: [] as R[],
			cursor: '',
			done: true,
			release: () => {},
			accept: (_result: unknown) => {},
		}
		pages.push(page)
		let active = true
		page.accept = (result: unknown) => {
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
				// SAFETY: native query rows passed structural validation above; Q supplies their projection.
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
		}

		const release = subscribe(client, options.query, input, page.accept, (cause) => {
			if (active && !stopped) fail(cause)
		})
		page.release = () => {
			active = false
			release()
		}
	}
	async function refresh() {
		const nextArgs = args()
		if (encode(nextArgs) !== encode(initialArgs)) {
			++refreshEpoch
			for (const page of pages) page.release()
			pages.length = 0
			runtime.journal.cancel(collection, new Error('Collection arguments changed'))
			initialArgs = nextArgs
			refusal = refusalIdentity(scope, name, nextArgs)
			key = JSON.stringify([
				1,
				scope,
				'collection',
				name,
				options.id,
				pageSize ?? null,
				'',
				encode(nextArgs),
				true,
			])
			const record = [...runtime.sources].find((item) => Object.is(item.collection, collection))
			if (record) {
				record.refusal = refusal
				record.key = key
			}
			permit = runtime.fence.acquire(refusal)
			received = false
			status = 'loading'
			hasMore = false
			clear()
			first = deferred<void>()
			open(nextArgs, null)
			await first.promise
			await accepted
			return
		}

		if (client.query && pages.length) {
			await Promise.all(
				pages.map(async (page) => page.accept(await client.query!(options.query, page.args))),
			)
			if (stopped) throw error
			await accepted
			return
		}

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
			// Reacquire one complete prefix. Independent moving page boundaries can leave holes.
			requestedItems = (requestedItems ?? 0) + pageSize!
			for (const page of pages) page.release()
			pages.length = 0
			open(initialArgs, null)
			await first.promise
			await accepted
		})().finally(() => {
			loadingMore = undefined
		}))
	}
	runtime.journal.register(collection, {
		// SAFETY: the journal registers only this collection's own rows for this key callback.
		key: (row) => keyOf(row as R),
		retain: () => () => {},
		refresh,
		accepted: () => runtime.ledger.wait(),
	})
	function editor<T extends object>(
		source: KitCollection<T>,
		edit: SyncOptimisticEditor,
		localId: string,
		targets: Set<string>,
	): KitEditor<T> {
		return {
			// SAFETY: the editor consumes application rows, excluding TanStack virtual metadata.
			insert: (row) => edit.insert(source as { id: string; toArray: T[] }, row),
			update(key, change) {
				const before = source.get(key)
				if (!before) throw new Error('Optimistic row is not in the collection')
				const draft: T = structuredClone(before)
				change(draft)
				const previous = new Map(Object.entries(before))
				const fields = Object.fromEntries(
					Object.entries(draft).filter(
						([field, value]) => encode(value) !== encode(previous.get(field)),
					),
				)
				// SAFETY: fields are the changed own properties of this collection's typed row.
				edit.patch(source as { id: string; toArray: T[] }, key, fields as Partial<T>)
			},
			delete: (key) => edit.remove(source, key),
			// SAFETY: temporary ids deliberately inhabit the query id slot until confirmation.
			localId: () => localId as T extends { _id: infer I } ? I : string,
			in: (other) => {
				const target = [...runtime.sources].find((item) => Object.is(item.collection, other))
				if (!target) throw new Error('Prediction target belongs to a different scope')
				targets.add(target.id)
				return editor(other, edit, localId, targets)
			},
		}
	}
	freshReaders.set(collection, async () => {
		if (stopped || runtime.closed) throw error ?? new Error('Collection is closed')
		if (client.query) {
			try {
				const result = await client.query(
					options.query,
					pageSize === undefined
						? args()
						: { ...args(), paginationOpts: { numItems: requestedItems!, cursor: null } },
				)
				const rows = pageSize !== undefined && isRow(result) ? result.page : result
				if (Array.isArray(rows) && rows.every(isRow)) return rows
				if (rows === null) return []
				if (isRow(rows)) return [rows]
				throw new Error('Invalid fresh query result')
			} catch (cause) {
				fail(cause)
				throw cause
			}
		}
		await refresh()
		return pages.flatMap((page) => page.rows)
	})
	// SAFETY: each mapped alias invokes its supplied mutation ref with its inferred args.
	collection.mutations = Object.fromEntries(
		Object.entries(options.mutations ?? {}).map(([alias, raw]) => {
			const config = 'mutation' in raw ? raw : { mutation: raw }
			const registration = options.id + '\n' + alias + '\n' + getFunctionName(config.mutation)
			const targets = new Set([options.id])
			runtime.queue.register(registration, {
				targets,
				activate(input, localId, answer, retry, predictionError) {
					const run = () =>
						runtime.journal.run(
							answer,
							{
								onPredictionError: predictionError,
								optimistic: config.optimistic
									? (edit) => config.optimistic!(input, editor(collection, edit, localId, targets))
									: undefined,
							},
							retry,
						)
					return collection.isReady() ? run() : collection.preload().then(run)
				},
				async landed(entry) {
					const rows = await freshReaders.get(collection)!()
					const input = decodeArgs(entry.args)
					if (config.landed) {
						// SAFETY: freshReaders is registered for Q and validates row structure.
						return config.landed(input, rows as R[])
					}
					if (!config.optimistic) return undefined
					return predictionLanded(collection, input, entry.clientKey!, config.optimistic)
				},
				confirmed(entry, result) {
					if (entry.clientKey && typeof result === 'string')
						runtime.rowKeys.set(result, entry.clientKey)
				},
			})
			return [
				alias,
				(input: DefaultFunctionArgs = {}) => {
					if (stopped || runtime.closed)
						return Promise.reject(error ?? new Error('Collection is closed'))
					if (!client.mutation)
						return Promise.reject(new Error('This Convex client has no mutation method'))
					return runtime.queue.enqueue(registration, getFunctionName(config.mutation), input)
				},
			]
		}),
	) as Functions<M>
	async function predictionLanded(
		source: KitCollection<R>,
		input: DefaultFunctionArgs,
		localId: string,
		predict: (args: DefaultFunctionArgs, tx: KitEditor<R>) => void,
	): Promise<boolean | undefined> {
		const copies = new Map<object, Map<Key, object>>()
		for (const item of runtime.sources) {
			const target = item.collection
			const rows = await freshReaders.get(target)!()
			copies.set(target, new Map(rows.map((row) => [target.getKeyFromItem(row), row])))
		}
		let changed = false,
			unknown = false
		function simulated<T extends object>(target: KitCollection<T>): KitEditor<T> {
			const rows = copies.get(target)
			if (!rows) throw new Error('Prediction target belongs to a different scope')
			return {
				insert(row) {
					const key = target.getKeyFromItem(row)
					// Temporary display identity cannot correlate an interrupted insert with a server id.
					if (key === localId) unknown = true
					if (encode(rows!.get(key)) !== encode(row)) changed = true
					rows!.set(key, row)
				},
				update(key, change) {
					const row = rows!.get(key)
					if (!row) {
						unknown = true
						return
					}
					// SAFETY: this map was populated from the target collection's fresh row reader.
					const draft = structuredClone(row) as T
					change(draft)
					if (encode(row) !== encode(draft)) changed = true
					rows!.set(key, draft)
				},
				delete(key) {
					if (rows!.delete(key)) changed = true
				},
				// SAFETY: temporary ids deliberately inhabit the query id slot until confirmation.
				localId: () => localId as T extends { _id: infer I } ? I : string,
				in: (other) => simulated(other),
			}
		}
		predict(input, simulated(source))
		return unknown ? undefined : !changed
	}

	// SAFETY: each query alias forwards its own ref and inferred args without caching.
	collection.queries = Object.fromEntries(
		Object.entries(options.queries ?? {}).map(([alias, ref]) => [
			alias,
			(args: DefaultFunctionArgs = {}) => {
				if (!client.query)
					return Promise.reject(new Error('This Convex client has no query method'))
				return client.query(ref, args)
			},
		]),
	) as Functions<P>

	runtime.sources.add({
		id: options.id,
		collection: eraseCollection(collection),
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
			runtime.journal.cancel(collection, cause instanceof Error ? cause : new Error(String(cause)))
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
		collection<Q extends Query, M extends MutationRefs = {}, P extends QueryRefs = {}>(
			input: Omit<KitCollectionOptions<Q, M, P>, keyof KitOptions>,
		) {
			// SAFETY: input omits exactly the common options supplied by this kit.
			return kitCollection({ ...options, ...input } as KitCollectionOptions<Q, M, P>)
		},
		purge: () => shared(options).purge(),
		close: () => shared(options).close(),
	}
}
function shared(options: KitOptions) {
	let adapter = options.adapter ?? defaultAdapters.get(options.client)
	if (!adapter) {
		adapter = memoryAdapter()
		defaultAdapters.set(options.client, adapter)
	}
	let clients = sessions.get(adapter)
	if (!clients) sessions.set(adapter, (clients = new WeakMap()))
	let scopes = clients.get(options.client)
	if (!scopes) clients.set(options.client, (scopes = new Map()))
	let current = scopes.get(options.scope)
	if (!current || current.closed) {
		current = session({ ...options, adapter })
		scopes.set(options.scope, current)
	}
	if (current.serverLedger !== !!options.serverLedger)
		throw new Error('Collections sharing a session must use the same serverLedger mode')
	return current
}
function session(options: KitOptions & { adapter: SyncPersistence }) {
	const { adapter, scope, client } = options
	const journal = optimisticWrites()
	const ledger = durabilityLedger(),
		origin = crypto.randomUUID()
	const channel = options.channel ?? adapter.channel
	let closed = false,
		writes = Promise.resolve()
	const sources = new Set<{
		refusal: string
		key: string
		id: string
		collection: Collection<object, Key>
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
	const rowKeys = new Map<string, string>()
	const queue = deliveryQueue({
		storage: adapter,
		serverLedger: options.serverLedger,
		scope,
		online: () => client.connectionState?.().isWebSocketConnected ?? true,
		execute: (ref, args) => {
			if (!client.mutation) return Promise.reject(new Error('Convex client has no mutation method'))
			return client.mutation(ref, args)
		},
		ledger: (action) => ledger.run('queue', 'queue', undefined, action),
		onRejected: (cause) => {
			if (authorizationRefusal(cause)) queue.hold()
		},
		onUncertain: options.onUncertain,
		...options.writes,
	})

	function deny(identity: string, error: unknown, publish = true) {
		queue.hold()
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
		queue.changed()
		for (const source of sources) source.connection()
	})
	ledger.subscribe(() => {
		for (const source of sources) source.notify()
	})
	async function purge(publish = true) {
		queue.beginPurge()
		for (const s of sources) s.stop(new Error('Collection scope purged'))
		const marking = ledger.run('purge-mark', 'purge', undefined, () => store.mark([null], false))
		if (publish) broadcast(null)
		await enqueue('purge', 'purge', async () => {
			await marking
			await store.purge(false)
			await queue.purge()
			fence.clear()
			acks.clear()
		})
	}
	return {
		journal,
		serverLedger: !!options.serverLedger,
		queue,
		rowKeys,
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
				await queue.retry()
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
			await queue.close()
			await ledger.wait()
		},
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
	if (value === undefined) return 'undefined'
	// SAFETY: query rows and mutation args originate from Convex; undefined is handled above.
	return JSON.stringify(convexToJson(value as Value))
}
function decode(value: string) {
	return jsonToConvex(JSON.parse(value))
}
function isRow(value: unknown): value is Record<string, Value> {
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

function eraseCollection<R extends object>(
	collection: Collection<R, Key, KitUtils, never>,
): Collection<object, Key> {
	const source: object = collection
	// SAFETY: the session invokes only row-independent lifecycle methods; getKey receives this collection's own validated rows.
	return source as Collection<object, Key>
}
