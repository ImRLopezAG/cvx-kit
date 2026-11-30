import { observableSnapshot } from './observable'
/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Convex subscriptions deliver opaque errors; cursor recovery inspects their public transport code. */
import {
	createCollection,
	whenSyncAccepted,
	type Collection,
	type SyncConfig,
	type UtilsRecord,
} from '@tanstack/db'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import type { ConvexClient } from 'convex/browser'
import { browseInsertion, browseMatches } from './automatic'
import {
	writeQueue,
	SyncRetryableWriteError,
	decodeWriteArgs,
	type SyncWriteQueueOptions,
} from './write-queue'
import { optimisticWrites, type SyncMutationOptions } from './optimistic'
import {
	getFunctionName,
	makeFunctionReference,
	type DefaultFunctionArgs,
	type FunctionReference,
	type PaginationOptions,
	type PaginationResult,
} from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import { createMemoryPersistence, type SyncPersistence } from './persistence'
import { gridFamily } from './grid'
import { durabilityLedger } from './ledger'
import { retainedStore, type SyncRetention } from './retention'
import { validInvalidation, type SyncInvalidationChannel } from './channel'
import { idleLease } from './lease'
import {
	refusalIdentity,
	refusalForStorage,
	isRefusalMarker,
	refusalFence,
	authorizationRefusal,
	type RefusalPermit,
} from './refusal'
import {
	deriveCoverage,
	isTrustedSyncManifest,
	type SyncManifest,
	type SyncPreview,
} from '../querying/shared/coverage'

export type SyncState = Readonly<{
	status: 'loading' | 'historical' | 'live' | 'stale' | 'error' | 'closed'
	empty: boolean | undefined
	error?: unknown
	persistenceError?: unknown
	restarted: boolean
	coverage?: 'complete' | 'partial' | 'unknown'
}>
export type SyncPendingRow<R extends object> = Partial<Omit<R, '_id' | '_creationTime'>> & {
	readonly _id: string
	readonly _creationTime?: never
	readonly _sync: { readonly pending: true; readonly clientKey: string }
}
export type SyncReadRow<R extends object> = R | SyncPendingRow<R>
/** A derived first-page frame deliberately has no exact continuation or exhaustion claim. */
export type SyncPageFrame<R extends object> =
	| (PaginationResult<SyncReadRow<R>> & { readonly derived: false })
	| Readonly<{
			derived: true
			coverage: 'complete' | 'partial'
			page: readonly SyncReadRow<R>[]
			continueCursor: null
			isDone?: never
			pageStatus?: never
			splitCursor?: never
	  }>
export interface SyncUtils extends UtilsRecord {
	getState(): SyncState
	subscribeState(listener: () => void): () => void
	/** Wait for a server answer and all writes accepted before this call settles. */
	awaitSync(): Promise<void>
	getSyncError(): unknown
	/** Hold an imperative reader. The returned release is idempotent. */
	retain(): () => void
	/** Renderer identity stays stable across a queued insert confirmation. */
	getRowKey(row: { readonly _id: string }): Key
}
export type SyncOptions = {
	client: ConvexCollectionClient &
		Partial<Pick<ConvexClient, 'mutation' | 'query'>> & {
			connectionState?(): { isWebSocketConnected: boolean }
			subscribeToConnectionState?(listener: () => void): () => void
		}
	/** Trusted deployment, viewer and effective grants. Open a new session when it changes. */
	scope: string
	persistence?: SyncPersistence
	manifest?: SyncManifest
	/** Default disk eligibility. False keeps reads and writes in memory. */
	persist?: boolean
	retention?: Partial<SyncRetention>
	now?: () => number
	channel?: SyncInvalidationChannel
	idleMs?: number
	writes?: SyncWriteQueueOptions
}
type Query<A extends DefaultFunctionArgs, R> = FunctionReference<'query', 'public', A, R>
type Key = string | number
type Settings<R> = { version?: string; order?: string; persist?: boolean; getKey?: (row: R) => Key }
type ListSettings<R> = Settings<R> &
	([R] extends [{ _id: string }] ? object : { getKey: (row: R) => Key })
type ReadInput<A, O> = {} extends A ? [args?: A, options?: O] : [args: A, options?: O]
type ListInput<A, R, Extra = object> =
	{} extends ListSettings<R>
		? ReadInput<A, ListSettings<R> & Extra>
		: [args: A, options: ListSettings<R> & Extra]
type PageArgs<A> = Omit<A, 'paginationOpts'> & { paginationOpts?: never }
type PageSettings = {
	pageSize?: number
	cursor?: string | null
	version?: string
	order?: string
	persist?: boolean
}

/** Open one authorized scope. Convex owns authorization and live delivery. */
export function createSync({
	client,
	scope,
	persistence = createMemoryPersistence(),
	manifest = {},
	persist = true,
	retention = {},
	now = Date.now,
	channel = persistence.channel,
	idleMs = 15_000,
	writes: writeOptions = {},
}: SyncOptions) {
	if (!Number.isSafeInteger(idleMs) || idleMs < 0)
		throw new Error('idleMs must be a nonnegative safe integer')
	const origin = crypto.randomUUID()
	const broadcast = (identity: string | null, kind: 'invalidate' | 'evict' = 'invalidate') => {
		if (identity !== null) invalidatePreviews()
		if (kind === 'evict' && identity !== null) evictLocal(identity)
		channel?.publish({ scope, identity, origin, kind })
	}
	const durable = durabilityLedger()
	const optimistic = optimisticWrites()
	const rowKeys = new Map<string, string>()
	const stableId = (id: string) => rowKeys.get(id) ?? id
	const store = retainedStore(persistence, scope, retention, now, broadcast)
	let coverageEpoch = 0
	let closed = false
	let releasing: Promise<void> | undefined
	let writes = Promise.resolve()
	const blocked = new Set<string>()
	void durable.run('store-load', 'load', undefined, () => store.flush())
	const fence = refusalFence(() =>
		durable.run('fence-load', 'load', undefined, () => persistence.pending(scope)),
	)
	const online = () => client.connectionState?.().isWebSocketConnected ?? true
	const outbox = writeQueue({
		scope,
		storage: persist ? persistence : createMemoryPersistence(),
		durable: persist && persistence.outbox !== undefined && persistence.durability === 'persistent',
		manifest,
		options: writeOptions,
		online,
		execute: (name, args) =>
			client.mutation!(makeFunctionReference<'mutation', DefaultFunctionArgs, Value>(name), args),
		confirmed: (entry, result) => {
			if (entry.clientKey && typeof result === 'string') rowKeys.set(result, entry.clientKey)
		},
		activate: (entry, answer, options, retryRefresh) => {
			const definition = manifest[entry.name]
			if (!isTrustedSyncManifest(manifest) || definition?.eligibility !== 'write')
				return Promise.reject(new Error('Queued mutation definition is unavailable'))
			return optimistic.run(
				answer,
				options,
				{
					definition,
					get args() {
						return decodeWriteArgs(entry.args)
					},
					clientKey: entry.clientKey,
				},
				retryRefresh,
			)
		},
		ledger: (action) => durable.run('outbox', 'queue', undefined, action),
	})

	const retiredGrids = new Set<() => Promise<void>>()
	const acknowledgements = new Map<
		string,
		{ permit: RefusalPermit; complete: () => Promise<void> }
	>()
	const sources = new Map<
		string,
		{
			collection: object
			refusal: string
			touch(): void
			connectionChanged(): void
			evict(): void
			discardPreview(): void
			stop(error?: unknown): void
			cleanup(): Promise<void>
		}
	>()
	const grids = new Map<
		string,
		{
			family: object
			connectionChanged(): void
			refusal: string
			deny(error: unknown): void
			keys: string[]
			evict(key: string): void
			close(): Promise<void>
		}
	>()
	const unsubscribeConnection = client.subscribeToConnectionState?.(() => {
		outbox.changed()
		for (const source of sources.values()) source.connectionChanged()
		for (const grid of grids.values()) grid.connectionChanged()
	})

	function enqueue<T>(
		id: string,
		kind: Parameters<typeof durable.run>[1],
		keys: readonly string[] | undefined,
		work: () => Promise<T>,
	) {
		const next = durable.run(id, kind, keys, () => writes.then(work))
		writes = next.then(
			() => {},
			() => {},
		)
		return next
	}
	const retiring = new Set<Promise<void>>()
	function invalidatePreviews() {
		++coverageEpoch
		for (const source of sources.values()) source.discardPreview()
	}
	function evictLocal(key: string) {
		sources.get(key)?.evict()
		for (const grid of grids.values()) if (grid.keys.includes(key)) grid.evict(key)
	}
	function mark(keys: (string | null)[]) {
		return durable.run(
			'mark:' + JSON.stringify(keys),
			'invalidation',
			keys.includes(null) ? undefined : keys.filter((key) => key !== null),
			() => store.mark(keys, false),
		)
	}
	function storage(permit: RefusalPermit) {
		return {
			read(key: string) {
				return durable.run(
					'cache:' + key,
					'cache',
					[key, permit.key],
					async () => {
						await fence.ready
						await store.flush()
						if (!permit.allows()) return
						const bytes = await store.read(key)
						return permit.allows() ? bytes : undefined
					},
					false,
				)
			},
			async write(key: string, bytes: string) {
				await fence.ready
				return permit.allows() ? store.write(key, bytes) : false
			},
		}
	}
	function grant(permit: RefusalPermit) {
		const wasDenied = fence.has(permit.key) || !fence.loaded || store.needsGrant(permit.key)
		if (!permit.grant()) return false
		// Deletion accepted before this answer drains before its tombstone is acknowledged.
		if (wasDenied) {
			const receipt = { permit, complete: store.grantAcknowledgement(permit.key) }
			acknowledgements.set(permit.key, receipt)
			void enqueue('ack:' + permit.key, 'ack', [permit.key], () => acknowledge(receipt))
		}
		return true
	}
	async function acknowledge(receipt: { permit: RefusalPermit; complete: () => Promise<void> }) {
		const { permit } = receipt
		if (permit.allows()) {
			await store.flush()
			await store.prepareGrant(permit.key)
			if (permit.allows()) await receipt.complete()
		}
		if (acknowledgements.get(permit.key) === receipt) acknowledgements.delete(permit.key)
	}
	function refuse(key: string, error: unknown, publish = true) {
		outbox.hold()
		fence.deny(key)
		invalidatePreviews()
		// Mark immediately, independently of payload writes. Keep the tombstone after deletion.
		const marking = mark([key])
		for (const [id, source] of sources)
			if (source.refusal === key) {
				sources.delete(id)
				source.stop(error)
				retire(source.cleanup())
			}
		for (const [id, grid] of grids)
			if (grid.refusal === key) {
				grids.delete(id)
				grid.deny(error)
				retiredGrids.add(grid.close)
			}
		if (publish) channel?.publish({ scope, identity: key, origin, kind: 'invalidate' })
		const pending = enqueue('refusal:' + key, 'invalidation', [key], () =>
			store.finishRefusal(key, marking),
		)
		void pending.catch(() => {})
		return pending
	}
	const unsubscribeChannel = channel?.subscribe((message) => {
		if (!validInvalidation(message, scope) || message.origin === origin || closed) return
		if (message.kind === 'evict') {
			invalidatePreviews()
			if (message.identity !== null) evictLocal(message.identity)
			return
		}
		if (message.identity !== null) {
			const key = isRefusalMarker(message.identity)
				? message.identity
				: refusalForStorage(message.identity)
			if (key) refuse(key, new Error('Access refused by a peer session'), false)
			return
		}
		void purgeSession(false).catch(() => {})
	})
	function retire(work: Promise<void>) {
		const tracked = durable.run('cleanup:' + crypto.randomUUID(), 'cleanup', undefined, () => work)
		retiring.add(tracked)
		void tracked.finally(() => retiring.delete(tracked)).catch(() => {})
	}
	function release() {
		if (releasing) return releasing
		closed = true
		outbox.close()
		unsubscribeConnection?.()
		optimistic.cancel(undefined, new Error('Sync session is closed'))
		unsubscribeChannel?.()
		const owned = [...sources.values()]
		for (const source of owned) source.stop()
		releasing = (async () => {
			const cleanups = [...grids.values()].map((grid) => grid.close())
			cleanups.push(
				...[...retiredGrids].map((close) => close()),
				...owned.map((source) => source.cleanup()),
			)
			for (const cleanup of cleanups) retire(cleanup)
			await Promise.allSettled(retiring)
			await writes
			retiredGrids.clear()
			grids.clear()
			sources.clear()
			fence.clear()
		})()
		return releasing
	}
	function purgeSession(publish = true) {
		if (publish) broadcast(null)
		invalidatePreviews()
		const through = durable.checkpoint()
		const marking = mark([null])
		return durable.run('purge', 'purge', undefined, async () => {
			await release()
			await writes
			await marking
			await store.purge(false)
			await outbox.purge()
			blocked.clear()
			acknowledgements.clear()
			durable.recovered(through)
		})
	}
	function identity(
		kind: string,
		ref: FunctionReference<'query'>,
		args: DefaultFunctionArgs,
		options: { version?: string; order?: string; persist?: boolean },
	) {
		const name = getFunctionName(ref)
		return JSON.stringify([
			1,
			scope,
			kind,
			name,
			options.version ?? '1',
			options.order ?? '',
			manifest[name]?.fingerprint ?? '',
			encode(args),
			options.persist ?? persist,
		])
	}

	async function findPreview(key: string, kind: string, args: DefaultFunctionArgs) {
		if (!isTrustedSyncManifest(manifest)) return
		if (kind !== 'list' && kind !== 'page') return
		const identityParts = JSON.parse(key)
		const definition = manifest[identityParts[3]]
		if (definition?.eligibility !== 'coverage' || fence.has(refusalForStorage(key)!)) return
		if (kind === 'page' && (!record(args.paginationOpts) || args.paginationOpts.cursor !== null))
			return
		const discoveryEpoch = coverageEpoch
		await store.flush()
		// Bound both candidate inspection and reads, including unrelated identities.
		const candidates = (await persistence.entries(scope))
			.sort((a, b) => b.usedAt - a.usedAt)
			.slice(0, 32)
		for (const entry of candidates) {
			if (entry.key === key || blocked.has(entry.key) || fence.has(refusalForStorage(entry.key)!))
				continue
			try {
				const parts = JSON.parse(entry.key)
				if (
					!Array.isArray(parts) ||
					parts.length !== identityParts.length ||
					parts.some((part, i) => i !== 7 && part !== identityParts[i])
				)
					continue
				const baseArgs = jsonToConvex(JSON.parse(parts[7]))
				if (!record(baseArgs)) continue
				const { filters: baseFilter, ...baseResidual } = baseArgs
				const { filters: targetFilter, ...targetResidual } = args
				if (encode(baseResidual) !== encode(targetResidual)) continue
				const snapshot = await storage(fence.acquire(refusalForStorage(entry.key)!)).read(entry.key)
				if (snapshot === undefined) continue
				const result = jsonToConvex(JSON.parse(snapshot))
				if (!validResult(kind, result)) continue
				if (kind === 'list' && Array.isArray(result)) {
					// SAFETY: validResult checked the list envelope; Convex decoding checked every row value.
					const preview = deriveCoverage(
						definition,
						baseFilter,
						targetFilter,
						result as Record<string, Value>[],
						true,
					)
					if (preview && discoveryEpoch === coverageEpoch) return preview
				} else if (record(result) && Array.isArray(result.page) && !result.pageStatus) {
					// SAFETY: validResult checked the page envelope; Convex decoding checked every row value.
					const preview = deriveCoverage(
						definition,
						baseFilter,
						targetFilter,
						result.page as Record<string, Value>[],
						result.isDone === true,
					)
					if (preview && discoveryEpoch === coverageEpoch) return preview
				}
			} catch {
				/* Malformed candidate is unusable. Exact restore owns invalidation/reporting. */
			}
		}
	}

	function resource<A extends DefaultFunctionArgs, R, Row extends object, Single extends boolean>(
		kind: string,
		ref: Query<A, R>,
		options: Settings<Row>,
		select: (result: R) => readonly Row[],
		single: Single,
		restart?: (args: A) => A,
		empty?: (result: R) => boolean,
		selectPreview?: (preview: SyncPreview) => readonly Row[],
	) {
		return (args: A) => {
			if (closed) throw new Error('Sync session is closed')
			const key = identity(kind, ref, args, options)
			const permit = fence.acquire(refusalIdentity(scope, getFunctionName(ref), args))
			const disk = storage(permit)
			const eligible = options.persist ?? persist
			const cached = sources.get(key)
			let lifetime: ReturnType<typeof idleLease>
			let state: SyncState = { status: 'loading', empty: undefined, restarted: false }
			const stateStore = observableSnapshot(() => ({
				...state,
				persistenceError: durable.error([key, permit.key]),
			}))
			let unobserveDurable = () => {}
			let run = readiness()
			const saved = snapshotLease()
			let discardHistorical = () => {}
			let refreshInFlight: Promise<void> | undefined
			let refreshServer: () => Promise<void> = async () => {
				throw new Error('Sync source is not subscribed')
			}
			let acceptedSync: Promise<void> = Promise.resolve()
			function invalidate() {
				if (!eligible) return
				blocked.add(key)
				broadcast(key, 'evict')
				const marking = mark([key])
				const pending = enqueue('remove:' + key, 'invalidation', [key, permit.key], async () => {
					await marking
					await store.remove(key, false)
					blocked.delete(key)
				})
				void pending.catch(() => {})
			}
			let stop = (error?: unknown) => {
				state = {
					...state,
					status: error === undefined ? 'closed' : 'error',
					error,
					empty: undefined,
					coverage: undefined,
				}
				stateStore.notify()
				run.reject(error ?? new Error('Sync session is closed'))
			}
			const utils: SyncUtils = {
				getState: stateStore.get,
				subscribeState: stateStore.subscribe,
				getSyncError: () => state.error,
				getRowKey: (row) => stableId(row._id),
				retain: () => lifetime.retain(),
				async awaitSync() {
					if (collection.status === 'idle') void collection.preload().catch(() => {})
					const generation = run
					try {
						await generation.live
					} catch (error) {
						await durable.wait([key, permit.key])
						throw error
					}
					await durable.wait([key, permit.key])
					if (generation !== run) throw new Error('Sync subscription was stopped')
					if (state.error !== undefined) throw state.error
					if (state.status === 'closed') throw new Error('Sync session is closed')
				},
			}
			const sync: SyncConfig<Row, Key> = {
				rowUpdateMode: 'full',
				sync(params) {
					if (lifetime.retired || closed) throw new Error('Sync source has been released')
					const generation = readiness()
					run = generation
					state = {
						status: 'loading',
						empty: undefined,
						restarted: false,
					}
					let active = true
					let received = false
					let epoch = 0
					let unsubscribe = () => {}
					const valid = () => active && !closed
					function publish(result: R, status: 'live' | 'historical') {
						if (!validResult(kind, result)) throw new Error('Invalid sync result shape')
						const rows = select(result)
						publishRows(rows, status, empty ? empty(result) : rows.length === 0)
					}
					function publishRows(
						rows: readonly Row[],
						status: 'live' | 'historical',
						empty: boolean,
						coverage?: 'complete' | 'partial',
					) {
						if (!permit.allows()) return
						const keys = new Set<Key>()
						for (const row of rows) {
							const key = getKey(row, options.getKey)
							if (keys.has(key)) throw new Error('Duplicate sync row key')
							keys.add(key)
						}
						params.begin({ snapshot: true })
						for (const row of rows) params.write({ type: 'insert', value: row })
						state = {
							...state,
							status: status === 'live' && !online() ? 'stale' : status,
							empty,
							error: undefined,
							coverage,
						}
						const accepted = whenSyncAccepted(optimistic.publish(collection, () => params.commit()))
						acceptedSync = accepted === true ? Promise.resolve() : accepted.then(() => {})
						if (accepted === true) {
							params.markReady()
							stateStore.notify()
						} else
							void accepted.then(() => {
								if (valid() && permit.allows()) {
									params.markReady()
									stateStore.notify()
								}
							})
					}
					discardHistorical = () => {
						if (state.status !== 'historical') return
						state = { ...state, status: 'loading', empty: undefined, coverage: undefined }
						clear()
					}
					function clear() {
						params.begin()
						params.truncate({ markReady: false })
						params.commit()
						stateStore.notify()
					}
					function failed(error: unknown, args: A, epochId: number) {
						if (!valid() || epochId !== epoch) return
						if (restart && !state.restarted && invalidCursor(error)) {
							received = true
							state = {
								...state,
								status: 'loading',
								empty: undefined,
								restarted: true,
								coverage: undefined,
							}
							clear()
							invalidate()
							++epoch
							unsubscribe()
							// Defer re-opening until a synchronous registration has returned its handle.
							queueMicrotask(() => {
								if (valid()) open(restart!(args))
							})
							return
						}
						received = true
						state = { ...state, status: 'error', empty: undefined, coverage: undefined, error }
						clear()
						params.fail(error)
						generation.reject(error)
						++epoch
						unsubscribe()
						if (authorizationRefusal(error) && !invalidCursor(error)) {
							void refuse(permit.key, error).catch(() => {})
						} else invalidate()
					}
					function open(args: A) {
						const epochId = ++epoch
						const receive = (result: R) => {
							void fence.ready
								.then(
									() => deliver(result),
									() => deliver(result),
								)
								.catch((error) => failed(error, args, epochId))
						}
						const deliver = (result: R) => {
							if (!valid() || epochId !== epoch || result === undefined) return
							try {
								if (!validResult(kind, result)) throw new Error('Invalid sync result shape')
								if (!grant(permit)) return
								received = true
								publish(result, 'live')
								const snapshot = encode(result)
								const admitted = saved.accept(snapshot)
								// A recovered head is not a snapshot of the original cursor page.
								if (!state.restarted && eligible) {
									void enqueue('cache:' + key, 'cache', [key, permit.key], async () => {
										return !blocked.has(key) && admitted() ? disk.write(key, snapshot) : false
									})
								}
								generation.resolve()
							} catch (error) {
								failed(error, args, epochId)
							}
						}
						const fail = (error: unknown) => failed(error, args, epochId)
						refreshServer = async () => {
							if (!client.query) throw new Error('Sync mutations require client.query')
							try {
								const result = await client.query(ref, args)
								if (!valid() || epochId !== epoch) throw new Error('Sync source was stopped')
								deliver(result)
								if (state.error !== undefined) throw state.error
							} catch (error) {
								if (
									authorizationRefusal(error) ||
									(online() && !(error instanceof SyncRetryableWriteError))
								)
									fail(error)
								throw error
							}
						}
						try {
							const release = subscribe(client, ref, args, receive, fail)
							if (!valid() || epochId !== epoch) release()
							else unsubscribe = release
						} catch (error) {
							fail(error)
						}
					}
					stop = (error?: unknown) => {
						if (!active) return
						optimistic.cancel(
							collection,
							error instanceof Error ? error : new Error('Sync source was stopped'),
						)
						active = false
						++epoch
						unsubscribe()
						state = {
							...state,
							status: error === undefined ? 'closed' : 'error',
							error,
							empty: undefined,
							coverage: undefined,
						}
						clear()
						generation.reject(error ?? new Error('Sync subscription was stopped'))
					}
					const restoreEpoch = saved.epoch
					const previewEpoch = coverageEpoch
					// Local I/O and the authoritative subscription race; the first server result wins forever.
					if (!eligible) {
						/* Memory-only reads never consult storage. */
					} else if (blocked.has(key)) invalidate()
					else
						void disk.read(key).then(
							async (snapshot) => {
								if (
									!valid() ||
									received ||
									blocked.has(key) ||
									!permit.allows() ||
									saved.epoch !== restoreEpoch
								)
									return
								if (snapshot === undefined) {
									let derived: SyncPreview | undefined
									try {
										derived = await findPreview(key, kind, args)
									} catch (error) {
										if (valid()) durable.report('cache:' + key, [key, permit.key], error)
										return
									}
									if (
										!derived ||
										previewEpoch !== coverageEpoch ||
										!valid() ||
										received ||
										blocked.has(key) ||
										!permit.allows() ||
										saved.epoch !== restoreEpoch
									)
										return
									// SAFETY: list candidates share this source's projection; page previews use an explicit frame constructor.
									const rows = selectPreview
										? selectPreview(derived)
										: (derived.rows as readonly Row[])
									publishRows(rows, 'historical', derived.rows.length === 0, derived.coverage)
									return
								}
								try {
									// SAFETY: each identity is written from this query's encoded result and versioned by the host.
									publish(jsonToConvex(JSON.parse(snapshot)) as R, 'historical')
								} catch (error) {
									durable.report('cache:' + key, [key, permit.key], error)
									invalidate()
								}
							},
							() => {},
						)
					open(args)
					return stop
				},
			}
			const config = {
				gcTime: 0,
				id: key,
				getKey: (row: Row) => getKey(row, options.getKey),
				sync,
				utils,
			}
			// SAFETY: the runtime flag and the inferred single-result marker are identical.
			const collection = (
				single
					? createCollection<Row, Key, SyncUtils>({ ...config, singleResult: true })
					: createCollection<Row, Key, SyncUtils>(config)
			) as Collection<Row, Key, SyncUtils, never> &
				(Single extends true ? { singleResult: true } : { singleResult?: never })
			if (cached) {
				cached.touch()
				// SAFETY: the identity includes resource kind and projection version, so matching sources share their shape.
				return cached.collection as typeof collection
			}
			lifetime = idleLease(idleMs, () => {
				if (sources.get(key)?.collection !== collection) return
				sources.delete(key)
				unlisten()
				unobserveDurable()
				stop()
				retire(collection.cleanup({ dependents: true }))
			})
			const unlisten = collection.on('subscribers:change', (event) =>
				lifetime.consumers(event.subscriberCount),
			)
			unobserveDurable = durable.subscribe(stateStore.notify)
			sources.set(key, {
				collection,
				refusal: permit.key,
				touch: lifetime.touch,
				connectionChanged() {
					if (!online() && state.status === 'live') {
						state = { ...state, status: 'stale' }
						stateStore.notify()
					}
				},
				discardPreview: () => {
					if (state.coverage === 'complete' || state.coverage === 'partial') discardHistorical()
				},
				evict: () => {
					saved.evict()
					discardHistorical()
				},
				stop: (error) => {
					lifetime.stop()
					unlisten()
					unobserveDurable()
					stop(error)
				},
				cleanup: () => collection.cleanup({ dependents: true }),
			})
			optimistic.register(collection, {
				kind,
				allows: () => !closed && !lifetime.retired && permit.allows(),
				sameId: (a, b) =>
					a === b ||
					(typeof a === 'string' && typeof b === 'string' && stableId(a) === stableId(b)),
				insertion: (candidate) => {
					const definition = manifest[getFunctionName(ref)]
					const frame = collection.toArray[0]
					if (
						!isTrustedSyncManifest(manifest) ||
						definition?.eligibility !== 'coverage' ||
						definition.table !== candidate.table ||
						kind !== 'page' ||
						!frame ||
						!('page' in frame) ||
						!Array.isArray(frame.page)
					)
						return
					// SAFETY: page sources validate every persisted and server frame as an array of object rows.
					return browseInsertion(
						definition,
						args,
						{
							page: frame.page as object[],
							isDone: 'isDone' in frame && frame.isDone === true,
							derived: 'derived' in frame && frame.derived === true,
							pageStatus:
								'pageStatus' in frame && frame.pageStatus === 'SplitRequired'
									? 'SplitRequired'
									: undefined,
						},
						candidate.row,
					)
				},
				ready: () =>
					state.status === 'live' || state.status === 'historical' || state.status === 'stale',
				matches: (row) => {
					const definition = manifest[getFunctionName(ref)]
					if (!isTrustedSyncManifest(manifest) || definition?.eligibility !== 'coverage') return
					// SAFETY: local query rows are Convex object projections.
					return browseMatches(definition, args, row as Record<string, Value>)
				},
				// SAFETY: registered rows have this source's selected row shape; page item keys use _id.
				key: (row) => (kind === 'page' ? getKey(row) : getKey(row as Row, options.getKey)),
				retain: () => lifetime.retain(),
				refresh: () =>
					(refreshInFlight ??= refreshServer().finally(() => {
						refreshInFlight = undefined
					})),
				accepted: () => acceptedSync,
			})
			return collection
		}
	}
	function paginatedResource<
		A extends DefaultFunctionArgs & { paginationOpts: PaginationOptions },
		R extends object,
	>(
		ref: Query<A, PaginationResult<R>>,
		options: { pageSize?: number; version?: string; order?: string; persist?: boolean } = {},
	) {
		const pageSize = options.pageSize ?? 25
		if (!Number.isSafeInteger(pageSize) || pageSize < 1)
			throw new Error('pageSize must be a positive integer')
		const source = resource<A, PaginationResult<R>, SyncPageFrame<R>, true>(
			'page',
			ref,
			{ ...options, getKey: () => 'page' },
			(result) => [{ ...result, derived: false }],
			true,
			(args) => {
				// SAFETY: paginationOpts is the only field changed; A requires the native pagination contract.
				return { ...args, paginationOpts: { cursor: null, numItems: pageSize } } as A
			},
			(result) => result.page.length === 0,
			(preview) => [
				{
					derived: true,
					coverage: preview.coverage,
					// SAFETY: candidate identity fixes the same query and public projection as R.
					page: preview.rows as readonly R[],
					continueCursor: null,
				},
			],
		)
		return {
			grid(
				args: Omit<A, 'paginationOpts'> & { paginationOpts?: never },
				viewOptions: { getKey?: (row: R) => Key } = {},
			) {
				if (closed) throw new Error('Sync session is closed')
				const queryArgs = { ...args, paginationOpts: { cursor: null, numItems: pageSize } }
				const eligible = options.persist ?? persist
				const key = identity('grid-head', ref, queryArgs, options)
				const permit = fence.acquire(refusalIdentity(scope, getFunctionName(ref), args))
				const disk = storage(permit)
				const cached = grids.get(key)
				if (cached) {
					// SAFETY: the query, options and canonical arguments determine this family's row type.
					return (cached.family as ReturnType<typeof gridFamily<R>>).view()
				}
				const exactKey = identity('page', ref, queryArgs, options)
				const headKey = identity('grid-head', ref, queryArgs, options)
				let received = false
				const saved = new Map([
					[headKey, snapshotLease()],
					[exactKey, snapshotLease()],
				])
				function remove(keys: string[]) {
					if (!eligible) return
					for (const key of keys) {
						blocked.add(key)
						broadcast(key, 'evict')
					}
					const marking = mark(keys)
					const pending = enqueue(
						'remove:' + headKey,
						'invalidation',
						[headKey, exactKey, permit.key],
						async () => {
							await marking
							await store.removeMany(keys, false)
							for (const key of keys) blocked.delete(key)
						},
					)
					void pending.catch(() => {})
				}
				function save(key: string, result: PaginationResult<R>) {
					if (!eligible) return
					const snapshot = encode(result),
						admitted = saved.get(key)!.accept(snapshot)
					void enqueue('cache:' + key, 'cache', [key, permit.key], async () => {
						return !blocked.has(key) && admitted() ? disk.write(key, snapshot) : false
					})
				}
				const lifetime = idleLease(idleMs, () => {
					if (grids.get(key)?.family !== family) return
					grids.delete(key)
					retire(family.close())
				})
				const family = gridFamily<R>(
					(range, receive, fail) => {
						const paginationOpts: PaginationOptions = { cursor: range.cursor, numItems: pageSize }
						if (range.endCursor !== undefined) paginationOpts.endCursor = range.endCursor
						// SAFETY: filters and required pagination options are assembled at this boundary.
						return subscribe(
							client,
							ref,
							{ ...args, paginationOpts } as A,
							(raw) => {
								const deliver = () => {
									if (raw === undefined) return
									received = true
									if ('paginationMode' in raw && raw.paginationMode === 'native-search') {
										fail(
											new Error(
												'Grid requires a bounded-range browse endpoint. Native search is unsupported',
											),
										)
										return
									}
									if (!validResult('page', raw)) {
										fail(new Error('Invalid sync result shape'))
										return
									}
									receive(raw)
								}
								void fence.ready.then(deliver, deliver).catch(fail)
							},
							fail,
						)
					},
					() => closed,
					{
						async read() {
							if (!eligible) return
							try {
								await fence.ready
							} catch (error) {
								durable.report('cache:' + headKey, [headKey, exactKey, permit.key], error)
								return
							}
							const refused = () => !permit.allows()
							if (refused()) return
							for (const key of [headKey, exactKey]) {
								if (!permit.allows()) continue
								if (blocked.has(key)) {
									remove([key])
									continue
								}
								try {
									const restoreEpoch = saved.get(key)!.epoch
									const bytes = await disk.read(key)
									if (closed || refused() || saved.get(key)!.epoch !== restoreEpoch) return
									if (bytes === undefined || blocked.has(key)) continue
									const value: unknown = jsonToConvex(JSON.parse(bytes))
									if (!validResult('page', value)) throw new Error('Invalid grid snapshot shape')
									if (
										record(value) &&
										(value.paginationMode === 'native-search' ||
											value.pageStatus === 'SplitRequired' ||
											value.pageStatus === 'SplitRecommended')
									)
										continue
									// SAFETY: only envelope structure is checked. Projection fields remain a host versioning responsibility.
									return value as PaginationResult<R>
								} catch (error) {
									durable.report('cache:' + headKey, [headKey, exactKey, permit.key], error)
									if (!received && !closed) remove([key])
								}
							}
						},
						write: (result) => save(headKey, result),
						exact: (result) => save(exactKey, result),
						invalidate: (error) => {
							if (authorizationRefusal(error) && !invalidCursor(error)) {
								void refuse(permit.key, error).catch(() => {})
							} else if (permit.allows()) remove([headKey, exactKey])
						},
						flush: () => durable.wait([headKey, exactKey, permit.key]),
						getError: () => durable.error([headKey, exactKey, permit.key]),
						subscribe: durable.subscribe,
						online,
					},
					viewOptions.getKey,
					invalidCursor,
					lifetime.consumers,
					{ ...permit, grant: () => grant(permit) },
				)

				grids.set(key, {
					family,
					connectionChanged: family.connectionChanged,
					refusal: permit.key,
					deny: (error) => {
						lifetime.stop()
						family.deny(error)
					},
					keys: [headKey, exactKey],
					evict: (key) => {
						saved.get(key)!.evict()
						family.evictHistorical()
					},
					close: () => {
						lifetime.stop()
						return family.close()
					},
				})
				return family.view()
			},
			page(
				args: Omit<A, 'paginationOpts'> & { paginationOpts?: never },
				cursor: string | null = null,
			) {
				// SAFETY: the caller supplies all non-pagination arguments, and the module supplies paginationOpts.
				return source({ ...args, paginationOpts: { cursor, numItems: pageSize } } as A)
			},
		}
	}
	return {
		async mutation<A extends DefaultFunctionArgs, R>(
			ref: FunctionReference<'mutation', 'public', A, R>,
			...input: ReadInput<
				A extends { _sync: unknown } ? LocalMutationArgs<Omit<NoInfer<A>, '_sync'>> : NoInfer<A>,
				SyncMutationOptions
			>
		): Promise<R> {
			if (closed) throw new Error('Sync session is closed')
			if (!client.mutation || !client.query)
				throw new Error('Sync mutations require client.mutation and client.query')
			const [args, options] = input
			const definition = manifest[getFunctionName(ref)]
			if (isTrustedSyncManifest(manifest) && definition?.eligibility === 'write') {
				// SAFETY: the registered constructor returns R; the queue retains that exact wire receipt.
				return outbox.enqueue(
					getFunctionName(ref),
					queryArgs<DefaultFunctionArgs>(args),
					options,
				) as Promise<R>
			}
			if (!online()) throw new Error('Opaque mutations cannot be called offline')
			// SAFETY: opaque references retain their original complete argument contract.
			return optimistic.run(
				() => client.mutation!(ref, queryArgs<A>(args as A | undefined)),
				options,
			)
		},
		one<A extends DefaultFunctionArgs, R extends object>(
			ref: Query<A, R | null> &
				(R extends readonly unknown[] | PaginationResult<unknown> ? never : object),
			...input: ReadInput<NoInfer<A>, Settings<NoInfer<R>>>
		) {
			const [args, options = {}] = input
			return resource(
				'one',
				ref,
				{ ...options, getKey: options.getKey ?? (() => 'singleton') },
				(result) => (result === null ? [] : [result]),
				true,
			)(queryArgs<A>(args))
		},
		list<A extends DefaultFunctionArgs, R extends object>(
			ref: Query<A, R[]> & (R extends PaginationResult<unknown> ? never : object),
			...input: ListInput<NoInfer<A>, NoInfer<R>>
		) {
			const [args, options = {}] = input
			return resource('list', ref, options, (result) => result, false)(queryArgs<A>(args))
		},
		paginated<
			A extends DefaultFunctionArgs & { paginationOpts: PaginationOptions },
			R extends object,
		>(ref: Query<A, PaginationResult<R>>, ...input: ReadInput<PageArgs<NoInfer<A>>, PageSettings>) {
			const [args, options = {}] = input
			return paginatedResource(ref, options).page(queryArgs<PageArgs<A>>(args), options.cursor)
		},
		grid<A extends DefaultFunctionArgs & { paginationOpts: PaginationOptions }, R extends object>(
			ref: Query<A, PaginationResult<R>>,
			...input: ListInput<PageArgs<NoInfer<A>>, NoInfer<R>, { pageSize?: number }>
		) {
			const [args, options = {}] = input
			return paginatedResource(ref, options).grid(queryArgs<PageArgs<A>>(args), options)
		},
		getWriteState: () => outbox.state(),
		subscribeWrites: (listener: () => void) => outbox.subscribe(listener),
		flushWrites: () => outbox.flush(),
		resumeWrites: () => outbox.resume(),
		dismissFailedWrite: (id: string) => outbox.dismiss(id),
		getStats: () => ({ sources: sources.size, grids: grids.size }),
		async retryInvalidations() {
			await enqueue('retry', 'retry', undefined, async () => {
				const through = durable.checkpoint()
				await durable.run('store-load', 'load', undefined, () => store.retry())
				await fence.retry()
				await outbox.retry()
				for (const permit of acknowledgements.values()) await acknowledge(permit)
				for (const key of blocked) await store.remove(key)
				blocked.clear()
				durable.recovered(through)
			})
		},
		async close() {
			await release()
			await durable.wait()
		},
		/** Close subscriptions, then durably delete this scope. */
		purge: () => purgeSession(),
	}
}

function queryArgs<A>(args: A | undefined): A {
	// SAFETY: only references with no required arguments permit omission in the public tuples.
	return (args ?? {}) as A
}

function readiness() {
	let resolve!: () => void
	let reject!: (error: unknown) => void
	const live = new Promise<void>((yes, no) => {
		resolve = yes
		reject = no
	})
	void live.catch(() => {})
	return { live, resolve, reject }
}

// oxlint-disable anti-slop/no-runtime-typeof -- Persisted values are untrusted; validate only the resource envelope, not projection fields.
function validResult(kind: string, value: unknown): boolean {
	if (kind === 'one') return value === null || record(value)
	if (kind === 'list') return Array.isArray(value) && value.every(record)
	return (
		record(value) &&
		Array.isArray(value.page) &&
		value.page.every(record) &&
		typeof value.isDone === 'boolean' &&
		typeof value.continueCursor === 'string' &&
		(value.splitCursor === undefined ||
			value.splitCursor === null ||
			typeof value.splitCursor === 'string') &&
		(value.pageStatus === undefined ||
			value.pageStatus === null ||
			value.pageStatus === 'SplitRequired' ||
			value.pageStatus === 'SplitRecommended')
	)
}
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Untrusted envelope fields stay unknown until validResult checks each required field.
function record(value: unknown): value is Record<string, unknown> {
	return (
		value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
	)
}
// oxlint-enable anti-slop/no-runtime-typeof

function getKey<R extends object>(row: R, custom?: (row: R) => Key): Key {
	if (custom) return custom(row)
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Default document keys are validated at the external row boundary.
	if ('_id' in row && typeof row._id === 'string') return row._id
	throw new Error('Supply getKey for projected rows')
}
function encode<T>(value: T): string {
	// SAFETY: Convex query arguments and results are native Convex values.
	return JSON.stringify(convexToJson(value as Value))
}
function invalidCursor(error: unknown): boolean {
	if (!error || !(error instanceof Object)) return false
	if ('code' in error && error.code === 'invalid-cursor') return true
	if ('data' in error && error.data instanceof Object) return invalidCursor(error.data)
	return false
}
function subscribe<A extends DefaultFunctionArgs, R>(
	client: ConvexCollectionClient,
	ref: Query<A, R>,
	args: A,
	receive: (result: R) => void,
	fail: (error: unknown) => void,
): () => void {
	if ('onUpdate' in client) return client.onUpdate(ref, args, receive, fail)
	// SAFETY: this generic bridge always supplies the query's required arguments.
	const watch = (
		client.watchQuery as (
			query: Query<A, R>,
			args: A,
		) => { localQueryResult(): R | undefined; onUpdate(callback: () => void): () => void }
	)(ref, args)
	const notify = () => {
		try {
			const value = watch.localQueryResult()
			if (value !== undefined) receive(value)
		} catch (error) {
			fail(error)
		}
	}
	const release = watch.onUpdate(notify)
	notify()
	return release
}

/** An eviction fences accepted writes and restore; only a changed live result admits again. */
function snapshotLease() {
	let epoch = 0
	let last: string | undefined
	let evicted = false
	return {
		get epoch() {
			return epoch
		},
		evict() {
			++epoch
			evicted = true
		},
		accept(snapshot: string) {
			if (snapshot !== last) evicted = false
			last = snapshot
			const acceptedEpoch = epoch
			return () => acceptedEpoch === epoch && !evicted
		},
	}
}

/** Only constructor-owned references admit local dependency ids; opaque mutation args remain unchanged. */
type LocalMutationArgs<A> = {
	[K in keyof A]: A[K] extends { readonly __tableName: string }
		? A[K] | import('./optimistic').SyncLocalId
		: A[K]
}
