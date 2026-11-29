/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters -- Convex subscriptions deliver opaque errors; cursor recovery inspects their public transport code. */
import {
	createCollection,
	whenSyncAccepted,
	type Collection,
	type SyncConfig,
	type UtilsRecord,
} from '@tanstack/db'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import {
	getFunctionName,
	type DefaultFunctionArgs,
	type FunctionReference,
	type PaginationOptions,
	type PaginationResult,
} from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import { createMemoryPersistence, type SyncPersistence } from './persistence'
import { gridFamily } from './grid'

export type SyncState = Readonly<{
	status: 'loading' | 'historical' | 'live' | 'error' | 'closed'
	empty: boolean | undefined
	error?: unknown
	persistenceError?: unknown
	restarted: boolean
}>
/** Reserved for future filter coverage. Phase 1 uses only the fingerprint in cache identity. */
export type SyncManifest = Readonly<Record<string, { readonly fingerprint: string }>>
export interface SyncUtils extends UtilsRecord {
	getState(): SyncState
	/** Wait for a server answer and all writes accepted before this call settles. */
	awaitSync(): Promise<void>
	getSyncError(): unknown
}
export type SyncOptions = {
	client: ConvexCollectionClient
	/** Trusted deployment, viewer and effective grants. Open a new session when it changes. */
	scope: string
	persistence?: SyncPersistence
	manifest?: SyncManifest
}
type Query<A extends DefaultFunctionArgs, R> = FunctionReference<'query', 'public', A, R>
type Key = string | number
type Settings<R> = { version?: string; order?: string; getKey?: (row: R) => Key }
type ListSettings<R> = Settings<R> &
	([R] extends [{ _id: string }] ? object : { getKey: (row: R) => Key })
type ReadInput<A, O> = {} extends A ? [args?: A, options?: O] : [args: A, options?: O]
type ListInput<A, R, Extra = object> =
	{} extends ListSettings<R>
		? ReadInput<A, ListSettings<R> & Extra>
		: [args: A, options: ListSettings<R> & Extra]
type PageArgs<A> = Omit<A, 'paginationOpts'> & { paginationOpts?: never }
type PageSettings = { pageSize?: number; cursor?: string | null; version?: string; order?: string }

/** Open one authorized scope. Convex owns authorization and live delivery. */
export function createSync({
	client,
	scope,
	persistence = createMemoryPersistence(),
	manifest = {},
}: SyncOptions) {
	let closed = false
	let closing: Promise<void> | undefined
	let writes = Promise.resolve()
	const blocked = new Set<string>()
	const invalidationErrors = new Map<string, unknown>()
	const sources = new Map<string, { collection: object; stop(): void; cleanup(): Promise<void> }>()
	const grids = new Map<string, { family: object; close(): Promise<void> }>()
	function enqueue(work: () => Promise<void>) {
		const next = writes.then(work)
		writes = next.catch(() => {})
		return next
	}
	function identity(
		kind: string,
		ref: FunctionReference<'query'>,
		args: DefaultFunctionArgs,
		options: { version?: string; order?: string },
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
		])
	}

	function resource<A extends DefaultFunctionArgs, R, Row extends object, Single extends boolean>(
		kind: string,
		ref: Query<A, R>,
		options: Settings<Row>,
		select: (result: R) => readonly Row[],
		single: Single,
		restart?: (args: A) => A,
		empty?: (result: R) => boolean,
	) {
		return (args: A) => {
			if (closed) throw new Error('Sync session is closed')
			const key = identity(kind, ref, args, options)
			const cached = sources.get(key)
			let state: SyncState = { status: 'loading', empty: undefined, restarted: false }
			let run = readiness()
			function invalidate() {
				const generation = run
				blocked.add(key)
				generation.pending = enqueue(async () => {
					try {
						await persistence.remove(scope, key)
						blocked.delete(key)
						invalidationErrors.delete(key)
					} catch (error) {
						invalidationErrors.set(key, error)
						state = { ...state, persistenceError: error }
						throw error
					}
				})
				void generation.pending.catch(() => {})
			}
			let stop = () => {
				state = { ...state, status: 'closed', empty: undefined }
				run.reject(new Error('Sync session is closed'))
			}
			const utils: SyncUtils = {
				getState: () => state,
				getSyncError: () => state.error,
				async awaitSync() {
					if (collection.status === 'idle') void collection.preload().catch(() => {})
					const generation = run
					try {
						await generation.live
					} catch (error) {
						await generation.pending
						throw error
					}
					await generation.pending
					if (generation !== run) throw new Error('Sync subscription was stopped')
					if (invalidationErrors.has(key)) throw invalidationErrors.get(key)
					if (state.error !== undefined) throw state.error
					if (state.status === 'closed') throw new Error('Sync session is closed')
				},
			}
			const sync: SyncConfig<Row, Key> = {
				rowUpdateMode: 'full',
				sync(params) {
					const generation = readiness()
					run = generation
					state = {
						status: 'loading',
						empty: undefined,
						restarted: false,
						persistenceError: invalidationErrors.get(key),
					}
					let active = true
					let received = false
					let epoch = 0
					let unsubscribe = () => {}
					const valid = () => active && !closed
					function publish(result: R, status: 'live' | 'historical') {
						if (!validResult(kind, result)) throw new Error('Invalid sync result shape')
						const rows = select(result)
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
							status,
							empty: empty ? empty(result) : rows.length === 0,
							error: undefined,
						}
						const accepted = whenSyncAccepted(params.commit())
						if (accepted === true) params.markReady()
						else
							void accepted.then(() => {
								if (valid()) params.markReady()
							})
					}
					function clear() {
						params.begin()
						params.truncate({ markReady: false })
						params.commit()
					}
					function failed(error: unknown, args: A, epochId: number) {
						if (!valid() || epochId !== epoch) return
						if (restart && !state.restarted && invalidCursor(error)) {
							received = true
							state = { ...state, status: 'loading', empty: undefined, restarted: true }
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
						state = { ...state, status: 'error', empty: undefined, error }
						clear()
						params.fail(error)
						generation.reject(error)
						++epoch
						unsubscribe()
						invalidate()
					}
					function open(args: A) {
						const epochId = ++epoch
						const receive = (result: R) => {
							if (!valid() || epochId !== epoch || result === undefined) return
							try {
								received = true
								publish(result, 'live')
								const snapshot = encode(result)
								// A recovered head is not a snapshot of the original cursor page.
								if (!state.restarted) {
									generation.pending = enqueue(async () => {
										if (!blocked.has(key)) await persistence.write(scope, key, snapshot)
									})
									void generation.pending.catch((error) => {
										if (valid()) state = { ...state, persistenceError: error }
									})
								}
								generation.resolve()
							} catch (error) {
								failed(error, args, epochId)
							}
						}
						const fail = (error: unknown) => failed(error, args, epochId)
						try {
							const release = subscribe(client, ref, args, receive, fail)
							if (!valid() || epochId !== epoch) release()
							else unsubscribe = release
						} catch (error) {
							fail(error)
						}
					}
					stop = () => {
						if (!active) return
						active = false
						++epoch
						unsubscribe()
						state = { ...state, status: 'closed', empty: undefined }
						clear()
						generation.reject(new Error('Sync subscription was stopped'))
					}
					// Local I/O and the authoritative subscription race; the first server result wins forever.
					if (blocked.has(key)) invalidate()
					else
						void persistence.read(scope, key).then(
							(snapshot) => {
								if (!valid() || received || blocked.has(key) || snapshot === undefined) return
								try {
									// SAFETY: each identity is written from this query's encoded result and versioned by the host.
									publish(jsonToConvex(JSON.parse(snapshot)) as R, 'historical')
								} catch (error) {
									state = { ...state, persistenceError: error }
									invalidate()
								}
							},
							(error) => {
								if (valid()) state = { ...state, persistenceError: error }
							},
						)
					open(args)
					return stop
				},
			}
			const config = { id: key, getKey: (row: Row) => getKey(row, options.getKey), sync, utils }
			// SAFETY: the runtime flag and the inferred single-result marker are identical.
			const collection = (
				single
					? createCollection<Row, Key, SyncUtils>({ ...config, singleResult: true })
					: createCollection<Row, Key, SyncUtils>(config)
			) as Collection<Row, Key, SyncUtils, never> &
				(Single extends true ? { singleResult: true } : object)
			if (cached) {
				// SAFETY: the identity includes resource kind and projection version, so matching sources share their shape.
				return cached.collection as typeof collection
			}
			sources.set(key, {
				collection,
				stop: () => stop(),
				cleanup: () => collection.cleanup({ dependents: true }),
			})
			return collection
		}
	}
	function paginatedResource<
		A extends DefaultFunctionArgs & { paginationOpts: PaginationOptions },
		R extends object,
	>(
		ref: Query<A, PaginationResult<R>>,
		options: { pageSize?: number; version?: string; order?: string } = {},
	) {
		const pageSize = options.pageSize ?? 25
		if (!Number.isSafeInteger(pageSize) || pageSize < 1)
			throw new Error('pageSize must be a positive integer')
		const source = resource(
			'page',
			ref,
			{ ...options, getKey: () => 'page' },
			(result) => [result],
			true,
			(args) => {
				// SAFETY: paginationOpts is the only field changed; A requires the native pagination contract.
				return { ...args, paginationOpts: { cursor: null, numItems: pageSize } } as A
			},
			(result) => result.page.length === 0,
		)
		return {
			grid(
				args: Omit<A, 'paginationOpts'> & { paginationOpts?: never },
				viewOptions: { getKey?: (row: R) => Key } = {},
			) {
				if (closed) throw new Error('Sync session is closed')
				const queryArgs = { ...args, paginationOpts: { cursor: null, numItems: pageSize } }
				const key = identity('grid-head', ref, queryArgs, options)
				const cached = grids.get(key)
				if (cached) {
					// SAFETY: the query, options and canonical arguments determine this family's row type.
					return (cached.family as ReturnType<typeof gridFamily<R>>).view()
				}
				const exactKey = identity('page', ref, queryArgs, options)
				const headKey = identity('grid-head', ref, queryArgs, options)
				let persistenceError: unknown
				let received = false
				let pending = Promise.resolve()
				function remove(keys: string[]) {
					for (const key of keys) blocked.add(key)
					pending = enqueue(async () => {
						for (const key of keys) {
							try {
								await persistence.remove(scope, key)
								blocked.delete(key)
								invalidationErrors.delete(key)
							} catch (error) {
								persistenceError = error
								invalidationErrors.set(key, error)
								throw error
							}
						}
					})
					void pending.catch(() => {})
				}
				function save(key: string, result: PaginationResult<R>) {
					pending = enqueue(async () => {
						if (!blocked.has(key)) await persistence.write(scope, key, encode(result))
					})
					void pending.catch((error) => {
						persistenceError = error
					})
				}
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
							},
							fail,
						)
					},
					() => closed,
					{
						async read() {
							for (const key of [headKey, exactKey]) {
								if (blocked.has(key)) {
									remove([key])
									continue
								}
								try {
									const bytes = await persistence.read(scope, key)
									if (closed) return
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
									persistenceError = error
									if (!received && !closed) remove([key])
								}
							}
						},
						write: (result) => save(headKey, result),
						exact: (result) => save(exactKey, result),
						invalidate: () => remove([headKey, exactKey]),
						async flush() {
							await pending
							if (invalidationErrors.has(headKey) || invalidationErrors.has(exactKey))
								throw persistenceError
						},
						getError: () => persistenceError,
					},
					viewOptions.getKey,
					invalidCursor,
				)

				grids.set(key, { family, close: family.close })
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
		close() {
			if (closing) return closing
			closed = true
			const owned = [...sources.values()]
			for (const source of owned) source.stop()
			closing = (async () => {
				await Promise.all([...grids.values()].map((grid) => grid.close()))
				grids.clear()
				await Promise.all(owned.map((source) => source.cleanup()))
				await writes
				sources.clear()
				if (invalidationErrors.size) throw invalidationErrors.values().next().value
			})()
			return closing
		},
		/** Close this scope before deleting it. No late callback can recreate its snapshots. */
		async purge() {
			// Purging is the recovery path when exact invalidation failed during close.
			await this.close().catch(() => {})
			await persistence.purge(scope)
			blocked.clear()
			invalidationErrors.clear()
		},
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
	return { live, resolve, reject, pending: Promise.resolve() }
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
