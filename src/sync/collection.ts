import { SyncError } from './errors'
import type { WriteTrace } from './write-trace'
import { normalizeError } from '../normalize-error'
import { eraseOnProtocolMismatch } from './storage-protocol'
import type { StorageErasureResult } from './persistence'
import {
	captureAdmission,
	checkAdmission,
	forwardedAdmissions,
	scopeUnavailable,
	type AdmissionRequest,
} from './admission'
import { mutationArgs } from './mutation-args'
import { writeSnapshotKey as writeKey } from './write-snapshot'
import { queryRows } from './query-result'
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- Convex callbacks, stored JSON and function-or-args options are parsed at this I/O boundary. */
import { scopePublicationCheck, ScopeRetiredError } from './opened-scopes'
import { deferredPersistence } from './deferred-persistence'
import {
	LocalClientError,
	stateError,
	queryEvidence,
	deniedQueryReceipt,
	denyQueryReceipt,
	denyClientQueryReceipts,
	clearDeniedQueryReceipts,
	clientBoundary,
	subscribeClientClose,
	subscribeClientError,
	clientError,
	ownedQuery,
	mutationsInFlight,
	canAcknowledge,
	canPublish,
	canAdmit,
	admissionFacts,
	recheckClient,
	restartClientQueries,
	refusalRecovery,
	checkedPublication,
	publicationCheck,
	warnUnconfirmedScope,
	freshClient,
} from './client'
import {
	deliveryQueue,
	rejectedDeliveryReply,
	type DeliveryReply,
	type KitWriteState,
	type UncertainWrite,
	decodeArgs,
} from './delivery'
import { optimisticWrites, type SyncOptimisticEditor, type PredictionMatch } from './journal'
import {
	createCollection,
	whenSyncAccepted,
	type Collection,
	type CollectionConfig,
	type UtilsRecord,
} from '@tanstack/db'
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
	restoredRefusalError,
	isRefusalMarker,
	sessionRefusal,
	queryRefusal,
} from './refusal'
import { validInvalidation, type SyncInvalidationChannel } from './channel'
import { observableSnapshot } from './observable'
import { cursorPages } from './pages'
import { platformOnline, subscribePlatformOnline } from './connectivity'
import { defaultRetention } from './retention'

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
	/** Extract the server row key from a mutation result. Bare string ids work without this. */
	key?: (result: FunctionReturnType<F>) => Key
	/** Correlate a pending temporary insert before its mutation result arrives. */
	matches?: (serverRow: R, predictedRow: R) => boolean
	optimistic?: (args: FunctionArgs<F>, tx: KitEditor<R>) => void
	landed?: (args: FunctionArgs<F>, rows: readonly R[]) => boolean
}
// Match mutationArgs: preserve primitives (including branded IDs) and built-in leaves.
type MutationInput<T> = T extends
	| string
	| number
	| boolean
	| bigint
	| symbol
	| null
	| undefined
	| ArrayBuffer
	| ArrayBufferView
	| Date
	| ((...args: never[]) => void)
	? T
	: T extends readonly unknown[]
		? { [K in keyof T]: MutationInput<T[K]> }
		: T extends object
			? // TanStack virtual values are discarded, never trusted as mutation fields.
				// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
				{ [K in keyof T]: MutationInput<T[K]> } & { [key: `$${string}`]: unknown }
			: T
type FunctionInput<F extends FunctionReference<'query' | 'mutation'>> = F extends Mutation
	? MutationInput<FunctionArgs<F>>
	: FunctionArgs<F>
type Functions<M extends Record<string, FunctionReference<'query' | 'mutation'>>> = {
	[K in keyof M]: (
		...args: {} extends FunctionArgs<M[K]>
			? [args?: FunctionInput<M[K]>]
			: [args: FunctionInput<M[K]>]
	) => M[K] extends Mutation
		? DeliveryReply<FunctionReturnType<M[K]>>
		: Promise<FunctionReturnType<M[K]>>
}

export type KitClient = (Pick<ConvexClient, 'onUpdate'> | Pick<ConvexReactClient, 'watchQuery'>) &
	Partial<Pick<ConvexClient, 'query' | 'mutation' | 'subscribeToConnectionState'>> & {
		connectionState?(): {
			isWebSocketConnected: boolean
			connectionCount?: number
			connectionRetries?: number
			hasInflightRequests?: boolean
			inflightMutations?: number
		}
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
	purge: () => Promise<void | StorageErasureResult>
	close: () => Promise<void>
	release: () => Promise<void>
	getWriteState: () => KitWriteState
	subscribeWrites: (listener: () => void) => () => void
	flushWrites: () => Promise<void>
	resumeWrites: () => Promise<void>
	retryWrite: (id: string) => Promise<void>
	discardWrite: (id: string) => Promise<void>
	clearFailed: () => Promise<void>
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
	/** Initial viewer. null means live UI only, no persistence or delivery. */
	scope: string | null
	/** Require applied and server-confirmed native authentication. Defaults to true.
	 * Set false only for an auth-free app whose scope is a storage partition. */
	auth?: boolean
	/** Undefined uses fail-closed server-error classification; returning false keeps saved rows. */
	isRefusal?: (error: unknown) => boolean | undefined
	/** Mutation session refusal override. Undefined defaults to UNAUTHENTICATED. */
	isSessionRefusal?: (error: unknown) => boolean | undefined
	/** All declared mutations use the server wrapper; sent writes can then be safely resent. */
	serverLedger?: boolean
	/** Await authoritative scope cleanup before storage or scoped publication. */
	beforeScope?: (scope: string, state: { confirmed: boolean }) => void | Promise<void>
	adapter?: SyncPersistence | Promise<SyncPersistence>
	retention?: Partial<SyncRetention>
	channel?: SyncInvalidationChannel
	onUncertain?: (
		write: UncertainWrite,
	) => void | 'retry' | 'discard' | Promise<void | 'retry' | 'discard'>
	writes?: {
		/** Opt-in, in-memory write metadata diagnostics; dump explicitly through this handle. */
		trace?: WriteTrace
		maxEntries?: number
		maxBytes?: number
		retryMs?: number
		failedMaxAgeMs?: number
		failedMaxEntries?: number
	}
}
type SessionOptions = Omit<KitOptions, 'scope'> & {
	scope: string
	pending: boolean
	hidePendingRows?: boolean
	waitForEvidence?: boolean
	deferRetired?: () => boolean
	deferConfirmedPreparation?: boolean
	requireEvidence?: boolean
	onConfirmed?: () => void | Promise<void>
	onRetired?: (cause: Error) => void
	subscriptions?: ReturnType<typeof retainedSubscriptions>
	initialPageId?: number
	initialScopeEpoch?: Promise<number>
	initialScopeAuthority?: () => Promise<void> | undefined
	preserveRows?: boolean
	initialDisplay?: {
		keys: Set<Key>
		observed: boolean
		pages?: ReturnType<typeof cursorPages<object>>
	}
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
		/** Idle subscription retention in milliseconds. Defaults to TanStack DB's 5 minutes.
		 * Non-positive or non-finite values disable automatic collection. */
		gcTime?: number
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
const callerOwners = new WeakMap<object, WeakMap<object, object>>()
const freshReaders = new WeakMap<object, () => Promise<object[]>>()
const sessions = new WeakMap<object, WeakMap<object, Map<string, ReturnType<typeof session>>>>()
const detachScope = new WeakMap<object, (preserve?: boolean) => void>()
// Preparation previews never enter the outgoing lifetime's durable queue.
const preparationPreviews = new WeakMap<
	object,
	Map<string, (input: DefaultFunctionArgs) => { clientKey: string; stop(): Promise<void> }>
>()
const predictionPermits = new WeakMap<object, () => boolean>()
const baseKeys = new WeakMap<object, Set<Key>>()
// Retain the installed declaration through detach; argument thunks may already have changed.
const collectionDeclarations = new WeakMap<object, string>()
const pageSessions = new WeakMap<object, { readonly id: number; readonly pending: boolean }>()
const retainedPageRanges = new WeakMap<object, { declaration: string; pages: unknown }>()
export function kitCollection<
	Q extends Query,
	M extends MutationRefs = {},
	P extends QueryRefs = {},
>(
	options: KitCollectionOptions<Q, M, P>,
	hydration?: {
		reuse: KitCollection<Extract<Row<Q>, object>, M, P>
		subscriptions?: ReturnType<typeof retainedSubscriptions>
		initialPageId?: number
		initialScopeEpoch?: Promise<number>
		initialScopeAuthority?: () => Promise<void> | undefined
		initialDisplay?: SessionOptions['initialDisplay']
	},
): KitCollection<Extract<Row<Q>, object>, M, P> {
	if (options.beforeScope) {
		const { id, query, args, mutations, queries, getKey, pageSize, gcTime } = options
		// Preparation needs the same replacement lifecycle as module-level kits.
		const kit = createKit(options)
		// SAFETY: these are the collection fields of the already-validated input type.
		const collection = kit.collection<Q, M, P>({
			id,
			query,
			args,
			mutations,
			queries,
			getKey,
			pageSize,
			gcTime,
		} as Omit<KitCollectionOptions<Q, M, P>, keyof KitOptions>)
		collection.utils.close = kit.close
		return collection
	}
	if (options.adapter instanceof Promise) void options.adapter.catch(() => {})
	return collectionForSession(
		{
			...options,
			...sessionOptions(options),
			subscriptions: hydration?.subscriptions,
			initialPageId: hydration?.initialPageId,
			initialScopeEpoch: hydration?.initialScopeEpoch,
			initialScopeAuthority: hydration?.initialScopeAuthority,
			initialDisplay: hydration?.initialDisplay,
		},
		hydration?.reuse,
	)
}
/** Internal seed bridge used by the lightweight public entry point. */
type KitHydration = {
	initialScope: string | null
	hadScope: boolean
	readonly scopeEpoch?: {
		scope: string
		promise: Promise<number>
		check(): Promise<void> | undefined
	}
	seed(id: string): KitCollection<object> | undefined
	subscriptions(id: string): ReturnType<typeof retainedSubscriptions> | undefined
	paginationId(id: string): number | undefined
	display?(id: string): SessionOptions['initialDisplay']
}
export function createKit(inputOptions: KitOptions, hydration?: KitHydration) {
	clientBoundary(inputOptions.client, inputOptions.auth)
	let invokingPreparation = false
	const preparations = new Set<object>()
	const beforeScope = inputOptions.beforeScope
	if (beforeScope)
		inputOptions = {
			...inputOptions,
			beforeScope: (scope, state) => {
				invokingPreparation = true
				try {
					const preparation = {}
					preparations.add(preparation)
					try {
						return Promise.resolve(beforeScope(scope, state)).finally(() => {
							preparations.delete(preparation)
						})
					} catch (cause) {
						preparations.delete(preparation)
						throw cause
					}
				} finally {
					invokingPreparation = false
				}
			},
		}
	const reentrant = () => new LocalClientError('beforeScope must not call kit lifecycle methods')
	if (inputOptions.adapter instanceof Promise) void inputOptions.adapter.catch(() => {})
	let initialScope = hydration
		? hydration.initialScope
		: inputOptions.scope !== null && freshClient(inputOptions.client)
			? inputOptions.scope
			: null
	let firstScope = inputOptions.scope
	let confirmedPreparationComplete = false
	let failed = false
	let requested = inputOptions.scope
	let hadScope = hydration?.hadScope ?? requested !== null
	let purged = false
	const scopeErrors = new Set<(cause: Error) => void>()
	function openOptions(next: string | null, confirming = false): SessionOptions {
		const deferConfirmedPreparation =
			!confirmedPreparationComplete &&
			!failed &&
			next !== null &&
			!confirming &&
			inputOptions.auth !== false &&
			next === firstScope &&
			!!inputOptions.beforeScope &&
			'close' in inputOptions.client
		const fresh =
			next !== null &&
			next === initialScope &&
			(hydration ? hydration.initialScope === initialScope : freshClient(inputOptions.client))
		return {
			...sessionOptions({ ...inputOptions, scope: next }),
			preserveRows: confirming,
			deferConfirmedPreparation,
			hidePendingRows: hadScope,
			waitForEvidence: fresh,
			deferRetired: deferConfirmedPreparation
				? () => !closed && !failed && next === requested && !confirmedPreparationComplete
				: fresh && !confirming
					? () => (hydration ? hydration.initialScope === next : initialScope === next)
					: undefined,
			requireEvidence: !fresh,
			beforeScope: confirming || next === null ? undefined : inputOptions.beforeScope,
			onConfirmed: () => {
				if (!purged && next === requested) return switchScope(next, true)
			},
			onRetired: (cause) => {
				if (next !== requested || closed || switching) return
				for (const listener of scopeErrors) listener(cause)
			},
		}
	}
	let options = openOptions(requested)
	const capturedEpoch = hydration?.scopeEpoch
	if (capturedEpoch?.scope === requested) {
		options.initialScopeEpoch = capturedEpoch.promise
		options.initialScopeAuthority = capturedEpoch.check
	}
	let switching = false
	let confirmingScope = false
	let openingScope = false
	let closed = false
	let closing: Promise<void> | undefined
	let generation = 0
	let admissionGeneration = 0
	let completion = Promise.resolve()
	let cancelConfirmation = () => {}
	let runtime: ReturnType<typeof session> | undefined
	const ownedSessions = new Set<ReturnType<typeof session>>()
	const currentSession = () => {
		if (!runtime) runtime = shared(options)
		for (const old of ownedSessions)
			if (old.closed && !old.queue.hasCallers()) ownedSessions.delete(old)
		ownedSessions.add(runtime)
		return runtime
	}
	const collections = new Map<
		string,
		{
			collection: object
			reopen(options: SessionOptions): void
			detach(preserve?: boolean): void
			dispose(): Promise<void>
		}
	>()
	const unavailable = () => closed || switching
	function switchScope(next: string | null, confirming = false): Promise<void> {
		if (invokingPreparation) return Promise.reject(reentrant())
		if (closed)
			return Promise.reject(new LocalClientError('The kit is closed', 'KIT_SCOPE_UNAVAILABLE'))
		if (!confirming && next === requested && switching && !failed) return completion
		if (!confirming && next === requested && !failed && !currentSession().closed)
			return completion.then(() => (next === null ? undefined : currentSession().verify()))
		if (next !== requested) ++admissionGeneration
		const sameScope = next !== null && next === requested
		if (firstScope === null && next !== null && !confirmedPreparationComplete) firstScope = next
		if (!hadScope && next !== null && freshClient(inputOptions.client)) initialScope = next
		else if (!confirming && next !== requested) initialScope = null
		cancelConfirmation()
		preparations.clear()
		purged = false
		requested = next
		hadScope ||= next !== null
		switching = true
		confirmingScope = confirming
		openingScope = confirming
		const epoch = ++generation
		const retiring = currentSession()
		const retirement = retiring.retirementError()
		const preserve =
			confirming ||
			(sameScope && retirement instanceof ScopeRetiredError && retirement.storageReplaced)
		const previous = completion
		// Same-scope confirmation replaces the engine, not the refusal cycle.
		const recoveryHandoff = preserve
			? [...retiring.sources].map((source) =>
					refusalRecovery(clientBoundary(inputOptions.client, inputOptions.auth), source.refusal),
				)
			: []
		const cancelled = deferred<void>()
		if (confirming) cancelConfirmation = () => cancelled.resolve()
		const detach = () => {
			for (const binding of collections.values()) binding.detach(preserve)
			const closing = retiring.close()
			void closing.catch(() => {})
			return closing
		}
		// A genuine scope change fences old callbacks before returning to the host.
		const closing = confirming ? undefined : detach()
		let hookRejected = false
		completion = (async () => {
			const retry = await previous.then(
				() => false,
				() => true,
			)
			if (confirming) {
				if (closed || epoch !== generation) return
				// Same-scope cleanup keeps its saved projection attached and non-authoritative.
				await Promise.race([
					Promise.resolve()
						.then(() => inputOptions.beforeScope?.(next!, { confirmed: true }))
						.catch((cause) => {
							hookRejected = true
							throw cause
						}),
					cancelled.promise.then(() => {
						throw new ScopeRetiredError()
					}),
				])
				if (closed || epoch !== generation) return
				confirmedPreparationComplete = true
				cancelConfirmation = () => {}
			}
			if (retry) {
				// Retryable failures still own durability work in the outgoing scope.
				// A retired binding can never repair it or authorize the replacement.
				if (!(retiring.ledger.error() instanceof ScopeRetiredError))
					await retiring.retry().catch((cause) => {
						if (!(cause instanceof ScopeRetiredError)) throw cause
					})
				await retiring.closeAfterRetry()
			} else if (!confirming || !('close' in inputOptions.client)) await (closing ?? detach())
			if (closed || epoch !== generation) return
			options = { ...openOptions(next, confirming), preserveRows: preserve }
			runtime = shared(options, confirming && 'close' in inputOptions.client)
			ownedSessions.add(runtime)
			const displayOpening = !confirming && !!options.deferConfirmedPreparation
			if (displayOpening) {
				openingScope = true
				for (const binding of collections.values()) binding.reopen(options)
			}
			await runtime.verify()
			if (closed || epoch !== generation) return
			if (confirming && 'close' in inputOptions.client) await detach()
			if (!displayOpening) for (const binding of collections.values()) binding.reopen(options)
			switching = false
			failed = false
		})()
			.catch((cause) => {
				if (cause instanceof ScopeRetiredError && (closed || epoch !== generation)) return
				if (epoch === generation) {
					failed = true
					initialScope = null
					if (
						confirming &&
						(hookRejected ||
							!('close' in inputOptions.client) ||
							cause instanceof ScopeRetiredError)
					) {
						for (const binding of collections.values()) binding.detach()
						void retiring.close().catch(() => {})
					}
					if (hookRejected || (confirming && cause instanceof ScopeRetiredError))
						for (const listener of scopeErrors)
							listener(cause instanceof Error ? cause : new SyncError(String(cause)))
				}
				throw cause
			})
			.finally(() => {
				for (const recovery of recoveryHandoff) recovery.release()
			})
		return completion
	}
	return {
		/** Matching initial scope may restore while the fresh client's auth is loading. */
		get initialScope() {
			return requested === initialScope &&
				(hydration ? hydration.initialScope === initialScope : freshClient(inputOptions.client))
				? initialScope
				: null
		},
		collection<Q extends Query, M extends MutationRefs = {}, P extends QueryRefs = {}>(
			input: Omit<KitCollectionOptions<Q, M, P>, keyof KitOptions>,
		) {
			if (closed) throw new LocalClientError('The kit is closed', 'KIT_SCOPE_UNAVAILABLE')
			const signature = () =>
				JSON.stringify([
					getFunctionName(input.query),
					input.pageSize,
					encode(typeof input.args === 'function' ? input.args() : (input.args ?? {})),
					Object.entries(input.mutations ?? {})
						.map(([alias, raw]) => [alias, getFunctionName('mutation' in raw ? raw.mutation : raw)])
						.sort(),
					// SAFETY: P constrains every query alias to a query reference.
					Object.entries(input.queries ?? {})
						.map(([alias, ref]) => [alias, getFunctionName(ref as Query)])
						.sort(),
				])
			const existing = collections.get(input.id)
			if (existing) {
				if (collectionDeclarations.get(existing.collection) !== signature())
					throw new SyncError(
						`Collection id ${input.id} has different query arguments; release it before reuse`,
					)
				// SAFETY: matching declarations retain the first typed handle across session replacement.
				return existing.collection as KitCollection<Extract<Row<Q>, object>, M, P>
			}
			if (!switching) currentSession()
			const displayDuringConfirmation = openingScope && 'close' in inputOptions.client
			const declarationOptions =
				switching && !displayDuringConfirmation
					? { ...sessionOptions({ ...inputOptions, scope: null }), hidePendingRows: true }
					: options
			if (switching) ownedSessions.add(shared(declarationOptions))
			const binding = switchableCollection<Q, M, P>(
				input,
				{
					...declarationOptions,
					subscriptions: hydration?.subscriptions(input.id),
					initialPageId: hydration?.paginationId(input.id),
					initialDisplay: hydration?.display?.(input.id),
				},
				unavailable,
				() => {
					collections.delete(input.id)
				},
				() => {
					currentSession().start()
					const confirmation = currentSession().confirm()
					if (closed || failed || requested === null) return
					const epoch = admissionGeneration
					const preparing =
						switching && confirmingScope
							? completion
							: (confirmation ??
								(!switching &&
								!currentSession().durablePrepared &&
								canAdmit(clientBoundary(inputOptions.client, inputOptions.auth))
									? currentSession().prepared.then(() => {
											currentSession().confirm()
											return completion
										})
									: undefined))
					return preparing?.then(() => {
						if (closed || epoch !== admissionGeneration) throw new ScopeRetiredError()
					})
				},
				() => (switching ? runtime?.queue.state() : undefined),
				(displayPermitted) => {
					const scope = requested,
						epoch = admissionGeneration
					return captureAdmission({
						client: inputOptions.client,
						auth: inputOptions.auth,
						scope,
						generation: epoch,
						current: () => !closed && requested === scope && epoch === admissionGeneration,
						displayPermitted,
						initial: requested === initialScope,
					})
				},
				// SAFETY: the seed is the real shell for this same typed declaration id.
				hydration?.seed(input.id) as KitCollection<Extract<Row<Q>, object>, M, P> | undefined,
			)
			collections.set(input.id, binding)
			if (switching && !displayDuringConfirmation) {
				binding.detach()
				void shared(declarationOptions)
					.close()
					.catch(() => {})
			}
			return binding.collection
		},
		setScope: (next: string | null) => switchScope(next),
		subscribeScopeErrors(listener: (cause: Error) => void) {
			scopeErrors.add(listener)
			return () => {
				scopeErrors.delete(listener)
			}
		},
		purge: () => {
			if (invokingPreparation) return Promise.reject(reentrant())
			purged = true
			++admissionGeneration
			initialScope = null
			cancelConfirmation()
			preparations.clear()
			++generation
			failed = true
			for (const binding of collections.values()) binding.detach()
			return currentSession().purge()
		},
		close() {
			if (invokingPreparation) return Promise.reject(reentrant())
			if (closing) return closing
			const ending = deferred<void>()
			closing = ending.promise
			void (async () => {
				cancelConfirmation()
				preparations.clear()
				closed = true
				scopeErrors.clear()
				const disposing = Promise.allSettled(
					[...collections.values()].map((binding) => binding.dispose()),
				)
				++generation
				try {
					const results = await Promise.allSettled([currentSession().close()])
					for (const result of [...results, ...(await disposing)])
						if (result.status === 'rejected') throw result.reason
				} finally {
					for (const old of ownedSessions) old.queue.closeStoredCallers()
					ownedSessions.clear()
				}
				await completion
			})().then(ending.resolve, ending.reject)
			return closing
		},
	}
}
function sessionOptions(options: KitOptions): SessionOptions {
	const fresh = options.scope !== null && freshClient(options.client)
	return options.scope === null
		? {
				...options,
				scope: crypto.randomUUID(),
				pending: true,
				adapter: memoryAdapter(),
				channel: undefined,
				beforeScope: undefined,
			}
		: {
				...options,
				scope: options.scope,
				pending: false,
				waitForEvidence: fresh,
				requireEvidence: !fresh && options.auth !== false,
			}
}

/** Keep the public handle and its subscriptions while replacing all scope-owned closures. */
function scopePreparationError(cause: unknown) {
	return cause instanceof ScopeRetiredError || cause instanceof LocalClientError
		? cause
		: new LocalClientError(
				cause instanceof Error ? cause.message : String(cause),
				'SCOPE_PREPARATION_FAILED',
				{ cause },
			)
}

function switchableCollection<Q extends Query, M extends MutationRefs, P extends QueryRefs>(
	input: Omit<KitCollectionOptions<Q, M, P>, keyof KitOptions>,
	initial: SessionOptions,
	unavailable: () => boolean,
	onRelease: () => void,
	confirmation: () => Promise<void> | undefined,
	pendingWrites: () => KitWriteState | undefined,
	capture: (displayPermitted: boolean) => AdmissionRequest,
	seed?: KitCollection<Extract<Row<Q>, object>, M, P>,
) {
	const subscriptions =
		initial.subscriptions ??
		('close' in initial.client
			? retainedSubscriptions(clientBoundary(initial.client, initial.auth))
			: undefined)
	let current!: KitUtils
	let detached = false
	let disposed = false
	const disposal = deferred<never>()
	const previews = new Set<{ stop(): Promise<void> }>()
	const disposeAdmissions = () => {
		disposed = true
		disposal.reject(scopeUnavailable())
		return Promise.all([...previews].map((preview) => preview.stop()))
	}
	type SyncStart = CollectionConfig<Extract<Row<Q>, object>, Key, never, KitUtils>['sync']['sync']
	let startSync: SyncStart
	let restartSync: (() => void) | undefined
	const bindSync = (start: SyncStart): SyncStart => {
		startSync = start
		return (params) => {
			let producer = startSync(params)
			const stop = () => {
				if (typeof producer === 'function') producer()
				else producer?.cleanup?.()
			}
			restartSync = () => {
				stop()
				producer = startSync(params)
			}
			return () => {
				restartSync = undefined
				stop()
			}
		}
	}
	let publication: ReturnType<typeof collection._deferPublication> | undefined
	let switchingWrites: KitWriteState = {
		online: false,
		canDeliver: false,
		pauseReason: 'scope',
		storageUnavailable: false,
		held: false,
		pendingCount: 0,
		pending: [],
		failed: [],
		predictionErrors: [],
	}
	let offState: (() => void) | undefined
	let offWrites: (() => void) | undefined
	const stateListeners = new Set<() => void>()
	const writeListeners = new Set<() => void>()
	const notifyState = () => {
		if (publication) {
			if (current.getState().status === 'loading') return
			publication.publish()
			publication = undefined
		}
		for (const listener of stateListeners) listener()
	}
	const notifyWrites = () => {
		for (const listener of writeListeners) listener()
	}
	const guard = <T>(action: () => Promise<T>) =>
		unavailable()
			? Promise.reject(
					new LocalClientError('The kit is closed or switching scope', 'KIT_SCOPE_UNAVAILABLE'),
				)
			: action()
	let stateSnapshot = seed?.utils.getState()
	let writeSnapshot = seed?.utils.getWriteState()
	let writeSnapshotKey = writeSnapshot ? writeKey(writeSnapshot) : ''
	const stable: KitUtils = {
		getState: () => {
			const value = current.getState()
			if (
				!stateSnapshot ||
				stateSnapshot.status !== value.status ||
				stateSnapshot.hasMore !== value.hasMore ||
				!Object.is(stateSnapshot.error, value.error) ||
				!Object.is(stateSnapshot.persistenceError, value.persistenceError)
			)
				stateSnapshot = value
			return stateSnapshot
		},
		subscribeState(listener) {
			stateListeners.add(listener)
			return () => {
				stateListeners.delete(listener)
			}
		},
		getWriteState: () => {
			const state = current.getWriteState()
			const pending = pendingWrites()
			let value = state
			if (pending && !detached && !disposed)
				value = {
					...state,
					canDeliver: false,
					pauseReason: pending.storageUnavailable ? 'storage' : 'preparing',
					storageUnavailable: pending.storageUnavailable,
					error: pending.error,
				}
			else if (detached || disposed) {
				if (
					switchingWrites.online !== state.online ||
					switchingWrites.storageUnavailable !== state.storageUnavailable ||
					switchingWrites.error !== state.error
				)
					switchingWrites = {
						...switchingWrites,
						online: state.online,
						pauseReason: !disposed && state.storageUnavailable ? 'storage' : 'scope',
						storageUnavailable: state.storageUnavailable,
						error: state.error,
					}
				value = switchingWrites
			}
			const key = writeKey(value)
			if (
				!writeSnapshot ||
				key !== writeSnapshotKey ||
				!Object.is(writeSnapshot.error, value.error)
			) {
				writeSnapshot = value
				writeSnapshotKey = key
			}
			return writeSnapshot
		},
		subscribeWrites(listener) {
			writeListeners.add(listener)
			return () => {
				writeListeners.delete(listener)
			}
		},
		async awaitSync() {
			try {
				await guard(() => current.awaitSync())
			} catch (cause) {
				const preparing = confirmation()
				if (!preparing) throw cause
				await preparing
				await guard(() => current.awaitSync())
			}
		},
		refresh: () => guard(() => current.refresh()),
		retryPersistence: () => guard(() => current.retryPersistence()),
		purge: () => guard(() => current.purge()),
		async close() {
			disposeAdmissions()
			subscriptions?.close()
			try {
				await current.close()
			} finally {
				await collection.cleanup({ dependents: true })
				offState?.()
				offWrites?.()
				onRelease()
			}
		},
		release: async () => {
			await disposeAdmissions()
			await current.release()
			subscriptions?.close()
			offState?.()
			offWrites?.()
			onRelease()
		},
		flushWrites: () => guard(() => current.flushWrites()),
		resumeWrites: () => guard(() => current.resumeWrites()),
		retryWrite: (id) => guard(() => current.retryWrite(id)),
		discardWrite: (id) => guard(() => current.discardWrite(id)),
		clearFailed: () => guard(() => current.clearFailed()),
		getRowKey: (row) => current.getRowKey(row),
	}
	const bind = (utils: KitUtils) => {
		offState?.()
		offWrites?.()
		current = utils
		detached = false
		offState = utils.subscribeState(notifyState)
		offWrites = utils.subscribeWrites(notifyWrites)
		return stable
	}
	const build = (options: SessionOptions, reuse?: KitCollection<Extract<Row<Q>, object>, M, P>) =>
		// SAFETY: the common kit options supply exactly the fields omitted from the declaration.
		collectionForSession(
			{
				...options,
				...input,
				subscriptions,
				initialPageId: reuse && reuse !== seed ? undefined : options.initialPageId,
			} as KitCollectionOptions<Q, M, P> & SessionOptions,
			reuse,
			bind,
			() => disposed,
			bindSync,
		)
	const collection = build(initial, seed)
	if (seed && current) Object.assign(collection.utils, stable)
	if (!current) {
		// An id may already have been acquired through the standalone entry point.
		bind({ ...collection.utils })
		Object.assign(collection.utils, stable)
	}
	let mutations = collection.mutations
	let queries = collection.queries
	let loadMore = collection.loadMore
	// Keep destructured functions valid too; each invocation selects the current scope.
	function aliases<F extends Record<string, FunctionReference<'query' | 'mutation'>>>(
		read: () => Functions<F>,
		mutation = false,
	): Functions<F> {
		// SAFETY: every declared alias retains its matching native ref and argument type.
		return Object.fromEntries(
			Object.keys(read()).map((alias) => {
				const invoke = (
					input: DefaultFunctionArgs,
					request?: AdmissionRequest,
					clientKey?: string,
				): DeliveryReply<unknown> => {
					const preparing = confirmation()
					void preparing?.catch(() => {})
					try {
						if (disposed || (unavailable() && !preparing)) throw scopeUnavailable()
						request ??= capture(predictionPermits.get(collection)?.() ?? false)
						checkAdmission(request, 'commit')
						input = decodeArgs(encode(mutationArgs(input)))
						if (!preparing)
							return forwardedAdmissions.get(read()[alias])!(input, request, clientKey)
						const preview = checkAdmission(
							request,
							'prediction',
							predictionPermits.get(collection)?.() ?? false,
						)
							? preparationPreviews.get(collection)?.get(alias)?.(input)
							: undefined
						if (preview) previews.add(preview)
						const stored = deferred<void>()
						const reply = Promise.race([
							preparing.catch((cause) => {
								throw scopePreparationError(cause)
							}),
							disposal.promise,
						])
							.then(() => {
								void preview?.stop()
								if (preview) previews.delete(preview)
								if (disposed || unavailable()) throw scopeUnavailable()
								checkAdmission(request!, 'commit')
								const actual = forwardedAdmissions.get(read()[alias])!(
									input,
									request!,
									clientKey ?? preview?.clientKey,
								)
								void actual.stored.then(stored.resolve, stored.reject)
								return actual
							})
							.catch((cause) => {
								void preview?.stop()
								if (preview) previews.delete(preview)
								stored.reject(cause)
								throw cause
							})
						void reply.catch(() => {})
						return Object.assign(reply, { stored: stored.promise })
					} catch (cause) {
						return rejectedDeliveryReply(cause)
					}
				}
				const call = (...args: Parameters<Functions<F>[string]>) =>
					mutation ? invoke(args[0] ?? {}) : guard(() => read()[alias](...args))
				if (mutation) forwardedAdmissions.set(call, invoke)
				return [alias, call]
			}),
		) as Functions<F>
	}
	const mutationAliases = aliases<M>(() => mutations, true)
	const queryAliases = aliases<P>(() => queries)
	const install = () => {
		collection.mutations = mutationAliases
		collection.queries = queryAliases
		collection.loadMore = () => guard(loadMore)
	}
	install()
	return {
		collection,
		async dispose() {
			disposeAdmissions()
			subscriptions?.close()
			offWrites?.()
			offState?.()
			if (publication) detachScope.get(collection)?.()
			publication?.publish()
			publication = undefined
			try {
				await collection.cleanup({ dependents: true })
			} catch (cause) {
				throw new LocalClientError(
					'Failed to clean up the collection',
					'COLLECTION_CLEANUP_FAILED',
					{ cause },
				)
			}
		},
		detach(preserve = false) {
			if (preserve) publication ??= collection._deferPublication()
			subscriptions?.hold()
			detached = true
			detachScope.get(collection)?.(preserve)
			offState?.()
			if (!preserve) {
				publication?.publish()
				publication = undefined
			}
			notifyWrites()
		},
		reopen(options: SessionOptions) {
			if (!options.preserveRows) subscriptions?.resetReceipts()
			build(options, collection)
			mutations = collection.mutations
			queries = collection.queries
			loadMore = collection.loadMore
			install()
			// Replace the producer inside the stable TanStack run. reload() coalesces
			// while an initial run is loading and can strand a newer session.
			// Idle or garbage-collected handles wait for their next consumer.
			if (restartSync) restartSync()
			notifyState()
			notifyWrites()
		},
	}
}
function collectionForSession<
	Q extends Query,
	M extends MutationRefs = {},
	P extends QueryRefs = {},
>(
	options: KitCollectionOptions<Q, M, P> & SessionOptions,
	reuse?: KitCollection<Extract<Row<Q>, object>, M, P>,
	bindUtils?: (utils: KitUtils) => KitUtils,
	terminal = () => true,
	bindSync?: (
		start: CollectionConfig<Extract<Row<Q>, object>, Key, never, KitUtils>['sync']['sync'],
	) => CollectionConfig<Extract<Row<Q>, object>, Key, never, KitUtils>['sync']['sync'],
): KitCollection<Extract<Row<Q>, object>, M, P> {
	type R = Extract<Row<Q>, object>
	const runtime = shared(options),
		{ scope } = options
	const client = clientBoundary(options.client, options.auth)
	const name = getFunctionName(options.query),
		pageSize = options.pageSize
	if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1))
		throw new SyncError('pageSize must be a positive safe integer')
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
	const aliases = [
		Object.entries(options.mutations ?? {})
			.map(([alias, raw]) => [alias, getFunctionName('mutation' in raw ? raw.mutation : raw)])
			.sort(),
		Object.entries(options.queries ?? {})
			.map(([alias, ref]) => [alias, getFunctionName(ref)])
			.sort(),
	]
	const definition = JSON.stringify(aliases)
	const declaration = (args: DefaultFunctionArgs) =>
		JSON.stringify([name, pageSize, encode(args), ...aliases])
	const existing = runtime.collections.get(options.id)
	if (existing) {
		if (existing.key() !== key || existing.definition !== definition)
			throw new SyncError(
				`Collection id ${options.id} has different query arguments; release it before reuse`,
			)
		// SAFETY: a session id binds its first declaration; repeated callers share that collection.
		return existing.collection as KitCollection<R, M, P>
	}
	let recovery = refusalRecovery(client, refusal, recover)
	type RefusalReceipt = { evidence: object | undefined; denied: boolean }
	const refusedSubscriptions = new Map<DefaultFunctionArgs, RefusalReceipt>()
	const admitResult = (args: DefaultFunctionArgs) => {
		const earlyRefusal = options.subscriptions?.refusalState(refusal)
		if (!runtime.fence.loaded && earlyRefusal === undefined && 'close' in options.client)
			return false
		if (!refused && !runtime.fence.has(refusal) && earlyRefusal !== true) return true
		const receipt = [...refusedSubscriptions].find(([input]) => encode(input) === encode(args))?.[1]
		if (!receipt) return false
		if (receipt.denied || runtime.fence.has(refusal) || earlyRefusal === true) {
			if (
				!canAcknowledge(client) ||
				('close' in options.client &&
					(receipt.evidence === queryEvidence(client, options.query, args) ||
						deniedQueryReceipt(client, refusal, args)?.evidence ===
							queryEvidence(client, options.query, args)))
			)
				return false
			permit = runtime.fence.acquire(refusal)
			receipt.denied = false
		}
		return true
	}
	const scopedSubscribe = (
		ref: Query,
		args: DefaultFunctionArgs,
		receive: (result: unknown) => void,
		failed: (cause: unknown) => void,
	): (() => void) => {
		const denied = deniedQueryReceipt(client, refusal, args)
		const receipt: RefusalReceipt = {
			evidence: (
				options.subscriptions?.receipt(ref, args) ?? {
					evidence: queryEvidence(client, ref, args),
				}
			).evidence,
			denied: denied !== undefined,
		}
		refusedSubscriptions.set(args, receipt)
		const accept = (result: unknown) => {
			if (admitResult(args)) receive(result)
		}
		checkedPublication(accept, runtime.checkActive)
		const attach = () => {
			const off = (options.subscriptions?.subscribe ?? subscribe.bind(null, client))(
				ref,
				args,
				accept,
				(cause) => {
					// Rechecks may replay the same refusal; a new server refusal fences every range again.
					if (
						!receipt.denied ||
						receipt.evidence === undefined ||
						receipt.evidence !== queryEvidence(client, ref, args)
					)
						failed(cause)
				},
			)
			return () => {
				refusedSubscriptions.delete(args)
				off()
			}
		}
		if (!options.beforeScope || 'close' in options.client) return attach()
		let active = true
		let off = () => {}
		void runtime.prepared.then(
			() => {
				if (!active) return
				try {
					off = attach()
				} catch (cause) {
					failed(
						new LocalClientError(
							'Failed to attach the query subscription',
							'QUERY_SUBSCRIPTION_FAILED',
							{ cause },
						),
					)
				}
			},
			// Preparation failure already has its scope error owner.
			() => {},
		)
		return () => {
			active = false
			off()
		}
	}
	const registrations: string[] = []
	const preserved =
		options.preserveRows && reuse && baseKeys.has(reuse) ? reuse.utils.getState() : undefined
	const observed =
		options.initialDisplay?.observed ||
		preserved?.status === 'live' ||
		preserved?.status === 'stale'
	let permit = runtime.fence.acquire(refusal),
		// Saved display continuity does not grant native query receipt authority.
		status: KitState['status'] =
			preserved?.status === 'historical'
				? 'historical'
				: observed
					? (preserved?.status ?? 'live')
					: 'loading',
		error: unknown,
		hasMore = options.initialDisplay?.pages?.hasMore() ?? preserved?.hasMore ?? false
	let scopeDetached = false
	let received = !!observed,
		stopped = false,
		refused = false,
		evicted = false,
		lastSnapshot: string | undefined,
		deferredSnapshot: string | undefined
	let adoptingDisplay = received
	let readOwner = new AbortController()
	let queryOwner = new AbortController()
	const replaceRead = () => {
		readOwner.abort()
		readOwner = new AbortController()
		return readOwner.signal
	}
	let clear = () => {}
	let finishRun = () => {}
	let stop = () => {},
		publish: (rows: R[], historical?: boolean) => void = () => {}
	let first = deferred<void>(),
		refreshEpoch = 0
	let accepted = Promise.resolve(),
		loadingMore: Promise<void> | undefined
	let base = deferred<void>()
	let cacheLoaded = deferred<void>()
	let lifetimeEnded = deferred<never>()
	let baseReady = false
	const pages: {
		args: DefaultFunctionArgs
		rows: R[]
		cursor: string
		done: boolean
		release(): void
		accept(result: unknown): void
	}[] = []
	const state = observableSnapshot<KitState>(() => ({
		status: runtime.clientError() ? 'error' : status,
		error: runtime.clientError() ?? error,
		hasMore,
		persistenceError: runtime.ledger.error(),
	}))
	let publications = 0,
		publicationGeneration = 0
	let latestPublication: { state(): void; ready(): void } | undefined
	const notifyState = () => {
		if (!publications) state.notify()
	}
	const keyOf = (row: R): Key => {
		if (options.getKey) return options.getKey(row)
		if ('_id' in row && (typeof row._id === 'string' || typeof row._id === 'number')) return row._id
		throw new SyncError('kitCollection requires getKey for rows without _id')
	}
	const pageConfig =
		pageSize === undefined
			? undefined
			: ({
					id:
						options.initialPageId ??
						(reuse && (options.preserveRows || pageSessions.get(reuse)?.pending)
							? pageSessions.get(reuse)?.id
							: undefined),
					size: pageSize,
					key: keyOf,
					maxBytes: Math.min(
						options.retention?.maxEntryBytes ?? defaultRetention.maxEntryBytes,
						options.retention?.maxBytes ?? defaultRetention.maxBytes,
					),
					subscribe: (input, receive, failed) =>
						scopedSubscribe(options.query, { ...initialArgs, ...input }, receive, failed),
					publish(rows, saved, more) {
						if (stopped || runtime.closed || !runtime.display(permit)) return
						received = true
						runtime.grant(permit)
						hasMore = more
						publish(rows)
						if (saved) {
							first.resolve()
							saveSnapshot(saved)
						}
					},
					fail,
					reset() {
						++refreshEpoch
						received = false
						baseReady = false
						hasMore = false
						status = 'loading'
						error = undefined
						evicted = true
						lastSnapshot = undefined
						first.reject(new SyncError('Pagination range invalidated'))
						first = deferred<void>()
						runtime.journal.reset(collection, clear)
						// Serialize removal behind older saves and before any replacement save.
						const invalidatedKey = key
						void runtime
							.enqueue('cache:' + invalidatedKey, 'cache', () =>
								runtime.store.remove(invalidatedKey, false),
							)
							.catch(() => {})
					},
				} satisfies Parameters<typeof cursorPages<R>>[0])
	// SAFETY: a hydrated controller belongs to this same query and validated row declaration.
	const adoptedPages = options.initialDisplay?.pages as
		| ReturnType<typeof cursorPages<R>>
		| undefined
	if (adoptedPages && pageConfig) adoptedPages.configure(pageConfig)
	const paginated = pageConfig ? (adoptedPages ?? cursorPages<R>(pageConfig)) : undefined
	const retainedRange = options.preserveRows && reuse ? retainedPageRanges.get(reuse) : undefined
	const retainedPages =
		retainedRange?.declaration === declaration(initialArgs) ? retainedRange.pages : undefined
	if (reuse) retainedPageRanges.delete(reuse)
	function saveSnapshot(value: unknown) {
		if (options.pending || !runtime.grant(permit) || !canAcknowledge(client)) return
		const bytes = encode(value)
		if (bytes !== lastSnapshot) evicted = false
		lastSnapshot = bytes
		persistSnapshot(bytes)
	}
	function persistSnapshot(bytes: string) {
		if (evicted) return
		deferredSnapshot = bytes
		void runtime
			.enqueue('cache:' + key, 'cache', async () => {
				if (!permit.allows() || stopped || evicted || bytes !== lastSnapshot) return false
				// SDK optimistic callbacks precede its inflight counter increment. This queued
				// check runs after that synchronous call, without wrapping the app's mutation.
				if (mutationsInFlight(client) || !canAcknowledge(client)) return false
				const saved = await runtime.store.write(key, bytes)
				if (deferredSnapshot === bytes) deferredSnapshot = undefined
				return saved
			})
			.catch(() => {})
	}
	const utils: KitUtils = {
		getState: state.get,
		subscribeState: state.subscribe,
		async awaitSync() {
			collection.startSyncImmediate()
			// Refusal keeps the subscription alive, but callers still reject until fresh success.
			await runtime.fence.ready
			if (refused || runtime.fence.has(refusal)) throw error ?? restoredRefusalError()
			await first.promise
			if (stopped || refused) throw error ?? new SyncError('Collection is closed')
			await accepted
			await runtime.ledger.wait()
			if (stopped || refused) throw error
		},
		async refresh() {
			if (stopped) throw error
			return refresh()
		},
		retryPersistence: runtime.retry,
		purge: () => runtime.purge(),
		async close() {
			try {
				await runtime.close()
			} finally {
				// Standalone collections own their session; kit scope detachment
				// keeps logical callers for adoption by the replacement session.
				if (!bindUtils) runtime.queue.closeStoredCallers()
			}
		},
		async release() {
			runtime.start()
			await runtime.queue.prepare()
			if (runtime.queue.state().pendingCount)
				throw new SyncError(
					'Finish or discard pending session writes before releasing a collection',
				)
			if (stopped) return
			stopped = true
			recovery.release()
			readOwner.abort()
			queryOwner.abort()
			status = 'closed'
			// oxlint-disable-next-line anti-slop/no-known-value-widening -- One state error slot holds either server failures or this local lifecycle failure.
			error = new SyncError('Collection was released')
			stop()
			publish = () => {}
			runtime.journal.release(collection)
			for (const registration of registrations) runtime.queue.unregister(registration)
			for (const source of runtime.sources)
				if (source.collection === eraseCollection(collection)) runtime.sources.delete(source)
			runtime.collections.delete(options.id)
			freshReaders.delete(collection)
			state.notify()
			await collection.cleanup({ dependents: true })
		},
		getWriteState: runtime.queue.state,
		subscribeWrites: runtime.queue.subscribe,
		flushWrites: () => {
			runtime.start()
			return runtime.queue.flush()
		},
		resumeWrites: () => {
			runtime.start()
			return runtime.queue.resume()
		},
		retryWrite: (id) => {
			runtime.start()
			return runtime.queue.retryWrite(id)
		},
		discardWrite: (id) => {
			runtime.start()
			return runtime.queue.discardWrite(id)
		},
		clearFailed: () => {
			runtime.start()
			return runtime.queue.clearFailed()
		},
		getRowKey: (row) => runtime.rowKeys.get(row._id) ?? row._id,
	}
	// SAFETY: mutations, queries and loadMore are assigned before this real collection is returned.
	const config: CollectionConfig<R, Key, never, KitUtils> = {
		id: options.id + ':' + key,
		getKey: keyOf,
		utils: bindUtils?.(utils) ?? utils,
		gcTime: options.gcTime,
		sync: {
			rowUpdateMode: 'full',
			sync(params) {
				finishRun = params.markReady
				if (stopped || runtime.closed) {
					// A scope handoff may precede the first subscriber. Keep that
					// subscriber loading until reopen installs the replacement run.
					if (bindUtils && !terminal()) return () => {}
					throw new SyncError('Collection is closed')
				}
				const previousRecovery = recovery
				recovery = refusalRecovery(client, refusal, recover)
				previousRecovery.release()
				if (refused) recovery.refuse()
				runtime.start()
				first = deferred<void>()
				lifetimeEnded = deferred<never>()
				received = adoptingDisplay
				adoptingDisplay = false
				let active = true
				const valid = () => active && !stopped && !runtime.closed
				clear = () => {
					publicationGeneration++
					baseKeys.delete(collection)
					params.begin()
					params.truncate({ markReady: false })
					params.commit()
					state.notify()
				}
				const historicalPublications = new Set<() => void>()
				publish = (rows, historical = false) => {
					if (!valid() || !(historical ? permit.allows() : runtime.display(permit))) return
					const generation = ++publicationGeneration
					const current = () => valid() && generation === publicationGeneration
					const keys = new Set<Key>()
					for (const row of rows) {
						const k = keyOf(row)
						if (keys.has(k)) throw new SyncError('Duplicate collection row key')
						keys.add(k)
					}
					const publication = collection._deferPublication()
					const nextStatus = historical ? 'historical' : runtime.online() ? 'live' : 'stale'
					latestPublication = {
						state() {
							if (current()) status = nextStatus
						},
						ready() {
							if (current() && (!historical || !runtime.ledger.error())) params.markReady()
						},
					}
					publications++
					let published = false
					const releasePublication = () => {
						if (published) return
						published = true
						historicalPublications.delete(releasePublication)
						publications--
						const latest = latestPublication
						if (publications === 0) latest?.state()
						publication.publish()
						if (publications !== 0) return
						notifyState()
						latest?.ready()
					}
					if (historical) historicalPublications.add(releasePublication)
					const previousKeys = baseKeys.get(collection)
					// A first load has no base to replace. A snapshot during reload
					// would mark it ready before held row events reach dependents.
					params.begin({ snapshot: previousKeys === undefined && collection.status !== 'loading' })
					if (previousKeys)
						for (const key of previousKeys)
							if (!keys.has(key)) params.write({ type: 'delete', key })
					for (const row of rows)
						params.write({ type: previousKeys?.has(keyOf(row)) ? 'update' : 'insert', value: row })
					baseKeys.set(collection, keys)
					error = undefined
					refused = false
					if (!historical) recovery.accept()
					const result = whenSyncAccepted(
						runtime.journal.publish(collection, () => params.commit()),
					)
					// Commit the base before preparing predictions, but keep row events private
					// until durable proposals have been rebuilt over it (including offline).
					accepted = Promise.resolve(result)
						.then(async () => {
							if (!current()) return
							baseReady = true
							base.resolve()
							if (!historical && 'close' in options.client) {
								// The current server base supersedes any held saved base.
								for (const release of historicalPublications) release()
								releasePublication()
							}
							if (!historical || runtime.queue.needsPreparation()) await runtime.queue.prepare()
						})
						.finally(releasePublication)
					void accepted.catch(() => {})
				}
				stop = () => {
					publicationGeneration++
					recovery.release()
					lifetimeEnded.reject(error ?? new LocalClientError('Collection subscription stopped'))
					readOwner.abort()
					queryOwner.abort()
					active = false
					paginated?.stop()
					for (const page of pages) page.release()
					pages.length = 0
					first.reject(error ?? new SyncError('Collection subscription stopped'))
				}
				const epoch = refreshEpoch
				void runtime.ledger
					.run(
						'cache:' + key,
						'cache',
						[key, refusal],
						async () => {
							await runtime.fence.ready
							if (valid() && runtime.fence.has(refusal) && !refused) {
								// Restore diagnostics without moving the subscription's freshness boundary.
								refused = true
								recovery.refuse()
								error = restoredRefusalError()
								status = 'error'
								first.reject(error)
								first = deferred<void>()
								notifyState()
							}
							// Only the retained first-scope designation permits historical
							// restoration before this client has confirmed its viewer.
							if (options.requireEvidence && !canAdmit(client)) return
							const bytes = await runtime.store.read(key)
							await runtime.checkActive()
							if (
								!bytes ||
								!valid() ||
								epoch !== refreshEpoch ||
								!permit.allows() ||
								(received && 'close' in options.client)
							)
								return
							try {
								const decoded = decode(bytes)
								const rows = paginated ? paginated.restore(decoded) : decoded
								// A synchronously rejected saved cursor has already reset the source.
								if (rows === null) return
								if (paginated) hasMore = paginated.hasMore()
								if (received) return
								if (!Array.isArray(rows) || !rows.every(isRow))
									throw new SyncError('Invalid saved collection rows')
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
					.finally(() => {
						if (valid() && options.waitForEvidence && !baseReady) {
							// An initial offline insert may predict over an empty local base.
							// This grants no server authority and does not mark an empty source ready.
							baseReady = true
							base.resolve()
						}
						if (valid()) {
							cacheLoaded.resolve()
							options.subscriptions?.settle()
							recheckClient(client)
						}
					})
				if (retainedPages) paginated?.restore(retainedPages)
				open(initialArgs, null)
				return () => {
					stop()
					active = false
					// Cleanup clears TanStack's rows. A retained handle must wait for
					// this next lifetime's base/cache before applying predictions.
					baseReady = false
					base = deferred<void>()
					cacheLoaded = deferred<void>()
					// Scope replacement may retain rows in this stable TanStack run.
					// Detachment already clears keys when those rows must be hidden.
					if (!scopeDetached) baseKeys.delete(collection)
				}
			},
		},
	}
	if (bindSync) config.sync.sync = bindSync(config.sync.sync)
	// SAFETY: aliases and loadMore are assigned before the collection is exposed.
	const collection = reuse ?? (createCollection<R, Key, KitUtils>(config) as KitCollection<R, M, P>)
	if (options.initialDisplay?.observed) baseKeys.set(collection, options.initialDisplay.keys)
	if (paginated)
		pageSessions.set(collection, {
			get id() {
				return paginated.id
			},
			pending: options.pending,
		})
	if (reuse) {
		reuse.config.sync = config.sync
		if (!bindUtils) Object.assign(reuse.utils, config.utils)
	}
	function fail(cause: unknown) {
		if (stopped || runtime.closed) return
		publicationGeneration++
		if (options.isRefusal?.(cause) ?? queryRefusal(cause)) {
			const plain = !(cause !== null && typeof cause === 'object' && 'data' in cause)
			runtime.deny(refusal, cause, true, true, plain)
			if (!options.pending) recovery.failed(cause)
		} else {
			error = stateError(cause)
			status = 'stale'
			first.reject(cause)
			state.notify()
		}
	}
	function open(caller: DefaultFunctionArgs, cursor: string | null) {
		if (paginated) {
			paginated.start()
			return
		}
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
			if (!admitResult(input)) return
			if (!active || stopped || runtime.closed || result === undefined || !runtime.display(permit))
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
						throw new SyncError('Invalid paginated query result')
					rows = result.page
					page.cursor = result.continueCursor
					page.done = result.isDone
				} else rows = queryRows(result)
				if (!Array.isArray(rows) || !rows.every(isRow))
					throw new SyncError(
						'kitCollection query must return objects, an object, null or a native page',
					)
				received = true
				runtime.grant(permit)
				// SAFETY: native query rows passed structural validation above; Q supplies their projection.
				page.rows = rows as R[]
				hasMore = pageSize !== undefined && !pages.at(-1)!.done
				const unique = new Map<Key, R>()
				for (const p of pages) for (const row of p.rows) unique.set(keyOf(row), row)
				const all = [...unique.values()]
				publish(all)
				first.resolve()
				saveSnapshot(all)
			} catch (cause) {
				fail(cause)
			}
		}

		const release = scopedSubscribe(options.query, input, page.accept, (cause) => {
			if (active && !stopped) fail(cause)
		})
		page.release = () => {
			active = false
			release()
		}
	}
	function waitForRefusalMetadata(signal: AbortSignal) {
		return new Promise<void>((resolve, reject) => {
			const cancel = () => {
				signal.removeEventListener('abort', cancel)
				reject(new LocalClientError('The query owner is closed'))
			}
			if (signal.aborted) {
				cancel()
				return
			}
			signal.addEventListener('abort', cancel, { once: true })
			void runtime.fence.ready.then(
				() => {
					signal.removeEventListener('abort', cancel)
					if (signal.aborted) cancel()
					else resolve()
				},
				(cause) => {
					signal.removeEventListener('abort', cancel)
					reject(cause)
				},
			)
		})
	}
	async function refresh() {
		const signal = replaceRead()
		const nextArgs = args()
		if (encode(nextArgs) !== encode(initialArgs)) {
			++refreshEpoch
			paginated?.stop()
			for (const page of pages) page.release()
			pages.length = 0
			runtime.journal.cancel(collection, new SyncError('Collection arguments changed'))
			initialArgs = nextArgs
			collectionDeclarations.set(collection, declaration(nextArgs))
			recovery.release()
			refusal = refusalIdentity(scope, name, nextArgs)
			recovery = refusalRecovery(client, refusal, recover)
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

		if (paginated && client.query) {
			try {
				await paginated.refresh(async (input) => {
					const args = { ...initialArgs, ...input }
					const result = await ownedQuery(client, options.query, args, signal)
					await waitForRefusalMetadata(signal)
					if (signal.aborted) throw new LocalClientError('The query owner is closed')
					if (!admitResult(args))
						throw new LocalClientError('Query has no fresh answer after refusal')
					return result
				})
			} catch (cause) {
				if (!signal.aborted) fail(cause)
				throw cause
			}
			await accepted
			return
		}
		if (client.query && pages.length) {
			try {
				await Promise.all(
					pages.map(async (page) => {
						const result = await ownedQuery(client, options.query, page.args, signal)
						await waitForRefusalMetadata(signal)
						if (signal.aborted) throw new LocalClientError('The query owner is closed')
						if (!admitResult(page.args))
							throw new LocalClientError('Query has no fresh answer after refusal')
						page.accept(result)
					}),
				)
			} catch (cause) {
				if (!signal.aborted) fail(cause)
				throw cause
			}
			if (stopped) throw error
			await accepted
			return
		}

		collection.startSyncImmediate()
		++refreshEpoch
		first.reject(new SyncError('Collection refresh replaced'))
		first = deferred<void>()
		received = false
		paginated?.stop()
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
			await paginated!.loadMore()
			await first.promise
			await accepted
			await runtime.ledger.wait()
		})().finally(() => {
			loadingMore = undefined
		}))
	}
	runtime.journal.register(collection, {
		ready: () => baseReady,
		// SAFETY: the journal registers only this collection's own rows for this key callback.
		key: (row) => keyOf(row as R),
		retain: () => {
			const subscription = collection.subscribeChanges(() => {})
			return () => subscription.unsubscribe()
		},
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
				if (runtime.journal.isSuspended(source)) return
				const before = source.get(key)
				if (!before) throw new SyncError('Optimistic row is not in the collection')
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
				if (!target) throw new SyncError('Prediction target belongs to a different scope')
				targets.add(target.id)
				return editor(other, edit, localId, targets)
			},
		}
	}
	freshReaders.set(collection, async () => {
		if (stopped || runtime.closed) throw error ?? new SyncError('Collection is closed')
		const signal = replaceRead()
		if (client.query) {
			try {
				if (paginated)
					return await paginated.fresh((input) =>
						ownedQuery(client, options.query, { ...args(), ...input }, signal),
					)
				const result = await ownedQuery(
					client,
					options.query,
					pageSize === undefined
						? args()
						: { ...args(), paginationOpts: { numItems: requestedItems!, cursor: null } },
					signal,
				)
				const rows = pageSize !== undefined && isRow(result) ? result.page : result
				if (Array.isArray(rows) && rows.every(isRow)) return rows
				if (rows === null) return []
				if (isRow(rows)) return [rows]
				throw new SyncError('Invalid fresh query result')
			} catch (cause) {
				if (!signal.aborted) fail(cause)
				throw cause
			}
		}
		await refresh()
		return pages.flatMap((page) => page.rows)
	})
	predictionPermits.set(collection, () => runtime.canPredict())
	const previews = new Map<
		string,
		(input: DefaultFunctionArgs) => { clientKey: string; stop(): Promise<void> }
	>()
	preparationPreviews.set(collection, previews)
	// SAFETY: each mapped alias invokes its supplied mutation ref with its inferred args.
	collection.mutations = Object.fromEntries(
		Object.entries(options.mutations ?? {}).map(([alias, raw]) => {
			const config = 'mutation' in raw ? raw : { mutation: raw }
			const resultKey = (result: FunctionReturnType<Mutation>): Key | undefined =>
				config.key ? config.key(result) : typeof result === 'string' ? result : undefined
			const registration = options.id + '\n' + alias + '\n' + getFunctionName(config.mutation)
			registrations.push(registration)
			const targets = new Set([options.id])
			previews.set(alias, (input) => {
				const answer = deferred<never>()
				const localId = `sync:local:${crypto.randomUUID()}` as const
				const preview = runtime.journal.run(() => answer.promise, {
					clientKey: localId,
					optimistic: config.optimistic
						? (edit) => config.optimistic!(input, editor(collection, edit, localId, targets))
						: undefined,
					onPredictionError: () => {},
				})
				void preview.catch(() => {})
				return {
					clientKey: localId,
					stop: () => {
						answer.reject(new LocalClientError('Preparation preview replaced'))
						return preview.then(
							() => {},
							() => {},
						)
					},
				}
			})
			runtime.queue.register(registration, {
				targets,
				optimistic: !!config.optimistic,
				activate(
					input,
					localId,
					answer,
					retry,
					predictionError,
					restoredTargets,
					pending,
					request,
				) {
					const prepared = deferred<void>()
					const retained: { unsubscribe(): void }[] = []
					const release = () => {
						for (const subscription of retained.splice(0)) subscription.unsubscribe()
					}
					const run = () => {
						try {
							if (!pending()) {
								prepared.resolve()
								return answer()
							}
							if (scopeDetached || (stopped && !refused) || runtime.closed)
								throw new LocalClientError('Collection scope changed')
							const presentation = runtime.journal.run(
								answer,
								{
									// SAFETY: deliveryQueue creates this id with the sync:local prefix.
									clientKey: localId as `sync:local:${string}`,
									key: resultKey,
									// SAFETY: this mutation predicts this collection's rows; cross-target callbacks must use shared correlation fields.
									matches: config.matches as PredictionMatch | undefined,
									onPredictionError: predictionError,
									optimistic:
										config.optimistic &&
										(!request || checkAdmission(request, 'prediction', runtime.canPredict(), true))
											? (edit) =>
													config.optimistic!(input, editor(collection, edit, localId, targets))
											: undefined,
								},
								retry,
							)
							prepared.resolve()
							return presentation
						} finally {
							// journal.run retains its edited sources synchronously.
							release()
						}
					}
					const sources = [...runtime.sources].filter((source) =>
						restoredTargets.includes(source.id),
					)
					const ready = sources.every((source) => source.ready()) && (baseReady || refused)
					const wait = () => {
						try {
							// A pending activation has no transaction yet to prevent producer GC.
							for (const target of new Set([
								collection,
								...sources.map((source) => source.collection),
							]))
								retained.push(target.subscribeChanges(() => {}))
							const rejected = deferred<never>()
							void answer().catch(rejected.reject)
							return Promise.race([
								Promise.all([
									Promise.race([base.promise, cacheLoaded.promise]),
									...sources.map((source) => Promise.race([source.base, source.cacheLoaded])),
								]),
								lifetimeEnded.promise,
								...sources.map((source) => source.lifetimeEnded),
								rejected.promise,
							]).then(run)
						} catch (cause) {
							release()
							throw cause
						}
					}
					const presentation = ready ? run() : wait()
					void presentation.catch((cause) => {
						release()
						prepared.reject(cause)
					})
					return { presentation, prepared: prepared.promise }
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
					const key = resultKey(result)
					if (entry.clientKey && key !== undefined)
						runtime.rowKeys.set(String(key), entry.clientKey)
				},
			})
			const admit = (
				input: DefaultFunctionArgs,
				request?: AdmissionRequest,
				clientKey?: string,
			) => {
				try {
					request ??= captureAdmission({
						client: options.client,
						auth: options.auth,
						scope: options.pending ? null : options.scope,
						generation: 0,
						current: () => !runtime.closed && !scopeDetached && (!stopped || refused),
						displayPermitted: runtime.canPredict(),
						initial: !!options.waitForEvidence,
					})
					checkAdmission(request, 'commit')
				} catch (cause) {
					return rejectedDeliveryReply(cause)
				}
				if ((stopped && !refused) || runtime.closed)
					return rejectedDeliveryReply(error ?? new SyncError('Collection is closed'))
				if (!client.mutation)
					return rejectedDeliveryReply(new SyncError('This Convex client has no mutation method'))
				runtime.start()
				return runtime.queue.enqueue(
					registration,
					getFunctionName(config.mutation),
					mutationArgs(input),
					clientKey,
					request,
				)
			}
			const mutate = (input: DefaultFunctionArgs = {}) => admit(input)
			forwardedAdmissions.set(mutate, admit)
			return [alias, mutate]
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
			if (!rows) throw new SyncError('Prediction target belongs to a different scope')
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
					return Promise.reject(new SyncError('This Convex client has no query method'))
				if (stopped || runtime.closed) return Promise.reject(new SyncError('Collection is closed'))
				queryOwner.abort()
				queryOwner = new AbortController()
				return ownedQuery(client, ref, args, queryOwner.signal)
			},
		]),
	) as Functions<P>

	function recover() {
		if (options.pending || stopped || !refused || !refusedSubscriptions.size || !recovery.request())
			return
		if (restartClientQueries(client)) return
		recovery.attempt()
		paginated?.stop()
		for (const page of pages) page.release()
		pages.length = 0
		open(initialArgs, null)
	}
	runtime.sources.add({
		get lifetimeEnded() {
			return lifetimeEnded.promise
		},
		get base() {
			return base.promise
		},
		get cacheLoaded() {
			return cacheLoaded.promise
		},
		ready: () => baseReady || refused,
		id: options.id,
		collection: eraseCollection(collection),
		refusal,
		key,
		notify: notifyState,
		recover,
		evict() {
			evicted = true
		},
		connection() {
			if (deferredSnapshot !== undefined && !mutationsInFlight(client))
				persistSnapshot(deferredSnapshot)
			if (
				status === 'live' &&
				(!runtime.online() || admissionFacts(client)?.authenticated === false)
			) {
				status = runtime.online() ? 'historical' : 'stale'
				state.notify()
			}
		},
		stop(cause, queryDenied = false, pending = false, keepRows = false) {
			publicationGeneration++
			refused = queryDenied
			if (queryDenied) recovery.refuse()
			if (!queryDenied)
				runtime.journal.cancel(
					collection,
					cause instanceof Error ? cause : new SyncError(String(cause)),
				)
			if (queryDenied) {
				for (const [args, receipt] of refusedSubscriptions) {
					receipt.evidence = queryEvidence(client, options.query, args)
					receipt.denied = true
					denyQueryReceipt(client, refusal, options.query, args)
				}
				paginated?.invalidate()
				for (const page of pages) page.rows = []
				first.reject(cause)
				first = deferred<void>()
			} else {
				stopped = true
				recovery.release()
			}
			readOwner.abort()
			queryOwner.abort()
			if (!queryDenied) runtime.collections.delete(options.id)
			error = pending ? undefined : stateError(cause)
			status = keepRows ? 'stale' : pending ? 'loading' : runtime.closed ? 'closed' : 'error'
			if (!queryDenied) stop()
			// A refusal/purge clears the authoritative collection as well as speculative rows.
			if (!queryDenied) publish = () => {}
			if (!keepRows) {
				if (queryDenied || bindUtils) runtime.journal.reset(collection, clear)
				else
					void runtime.ledger.run('collection-cleanup:' + options.id, 'cleanup', undefined, async () => {
						try {
							await collection.cleanup({ dependents: true })
						} catch (cause) {
							throw new LocalClientError(
								'Failed to clean up the collection',
								'COLLECTION_CLEANUP_FAILED',
								{ cause },
							)
						}
					})
			}
			if (!queryDenied && bindUtils) finishRun()
			state.notify()
		},
	})
	runtime.collections.set(options.id, { key: () => key, definition, collection })
	collectionDeclarations.set(collection, declaration(initialArgs))
	detachScope.set(collection, (preserve = false) => {
		if (preserve && paginated) {
			const saved = paginated.snapshot()
			if (saved)
				retainedPageRanges.set(collection, { declaration: declaration(initialArgs), pages: saved })
		} else retainedPageRanges.delete(collection)
		scopeDetached = true
		stopped = true
		recovery.release()
		if (!preserve) {
			// oxlint-disable-next-line anti-slop/no-known-value-widening -- Shared error slot also holds opaque server failures.
			error = new LocalClientError('Collection scope changed')
			status = 'loading'
		}
		readOwner.abort()
		queryOwner.abort()
		stop()
		runtime.journal.cancel(collection, new LocalClientError('Collection scope changed'))
		if (!preserve) {
			runtime.journal.reset(collection, clear)
			baseKeys.delete(collection)
		}
		publish = () => {}
		for (const registration of registrations) runtime.queue.unregister(registration)
		for (const source of runtime.sources)
			if (source.collection === eraseCollection(collection)) runtime.sources.delete(source)
		runtime.collections.delete(options.id)
		freshReaders.delete(collection)
		state.notify()
	})
	return collection
}
function shared(options: SessionOptions, replace = false) {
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
	if (!current || current.closed || replace) {
		const created = session({ ...options, adapter }, () => {
			if (scopes.get(options.scope) === created) scopes.delete(options.scope)
		})
		current = created
		scopes.set(options.scope, current)
	}
	if (current.serverLedger !== !!options.serverLedger)
		throw new SyncError('Collections sharing a session must use the same serverLedger mode')
	if (current.auth !== (options.auth !== false))
		throw new SyncError('Collections sharing a session must use the same auth mode')
	return current
}
function session(
	options: SessionOptions & { adapter: SyncPersistence | Promise<SyncPersistence> },
	onClose = () => {},
) {
	const { scope } = options
	let provisionalPreparation = false
	const persistence = deferredPersistence(
		options.adapter,
		options.channel,
		options.beforeScope
			? () => {
					// Preparation concerns viewer identity, not transport resync or mutation overlays.
					const confirmed = canAdmit(client)
					provisionalPreparation = !confirmed || !!options.deferConfirmedPreparation
					if (confirmed && options.deferConfirmedPreparation) return
					return options.beforeScope!(scope, { confirmed })
				}
			: undefined,
		scope,
		(raw) => {
			let owners = callerOwners.get(raw)
			if (!owners) callerOwners.set(raw, (owners = new WeakMap()))
			let owner = owners.get(options.client)
			if (!owner) owners.set(options.client, (owner = {}))
			queue.bindCallerOwner(owner, raw)
		},
	)
	const { adapter } = persistence
	const client = clientBoundary(options.client, options.auth)
	let durablePrepared = false
	void persistence.prepared
		.then(() => {
			durablePrepared = true
			queue.changed()
			recheckClient(client)
		})
		.catch((cause) => {
			if (!persistence.preparationFailed || closed) return
			for (const source of sources) source.stop(cause)
			options.onRetired?.(cause instanceof Error ? cause : new SyncError(String(cause)))
			void close().catch(() => {})
		})
	if (!options.pending) warnUnconfirmedScope(options.client)
	const journal = optimisticWrites()
	const ledger = durabilityLedger(),
		origin = crypto.randomUUID()
	const channel = adapter.channel
	// Capture this lifetime once; reading a current epoch on delivery would bless stale messages.
	const scopeEpoch =
		options.initialScopeEpoch ??
		adapter.scopeEpoch?.(scope) ??
		adapter.scopeRegistry?.epoch(scope) ??
		Promise.resolve(0)
	const authority = options.initialScopeAuthority ?? scopePublicationCheck(scopeEpoch)
	const checkActive = () => {
		confirmPreparation()
		return authority()?.catch((cause) => {
			if (cause instanceof ScopeRetiredError) retireSession(cause)
			if (dormant()) return
			throw cause
		})
	}
	let boundEpoch: number | undefined
	void scopeEpoch
		.then((epoch) => {
			boundEpoch = epoch
			recheckClient(client)
		})
		.catch((cause) => {
			// A lifetime without a bound epoch cannot safely accept retirement messages.
			if (cause instanceof ScopeRetiredError) retireSession(cause)
			else {
				persistence.cancelUnused(cause)
				void close().catch(() => {})
			}
		})
	let verificationError: Error | undefined
	let evidenceReady = !options.waitForEvidence
	let closing: Promise<void> | undefined
	const teardownErrors: Error[] = []
	let closed = false,
		writes = Promise.resolve()
	const sources = new Set<{
		lifetimeEnded: Promise<never>
		base: Promise<void>
		cacheLoaded: Promise<void>
		ready(): boolean
		refusal: string
		key: string
		id: string
		collection: Collection<object, Key>
		stop(error: unknown, queryDenied?: boolean, pending?: boolean, keepRows?: boolean): void
		evict(): void
		connection(): void
		notify(): void
		recover(): void
	}>()
	function broadcast(
		identity: string | null,
		kind: 'invalidate' | 'evict' | 'recover' = 'invalidate',
		refresh = false,
	) {
		if (kind === 'recover') {
			if (identity !== null) channel?.publish({ scope, identity, kind, origin })
		} else channel?.publish({ scope, identity, kind, origin, refresh })
	}
	const store = retainedStore(adapter, scope, options.retention ?? {}, Date.now, (key, kind) => {
		if (kind === 'evict') for (const s of sources) if (s.key === key) s.evict()
		broadcast(key, kind)
	})
	const fence = refusalFence(() =>
		ledger.run('fence-load', 'load', undefined, () => adapter.pending(scope)),
	)
	void ledger.run('store-load', 'load', undefined, () => store.flush())
	const acks = new Map<
		string,
		{ recovery: boolean; allows(): boolean; complete(): Promise<void> }
	>()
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
	const collections = new Map<string, { key(): string; definition: string; collection: object }>()
	const rowKeys = new Map<string, string>()
	const queue = deliveryQueue({
		retainOutcomes: true,
		traceClient: options.client,
		traceStorageDeferred: true,
		observeClose: (listener) => subscribeClientClose(client, listener),
		storage: adapter,
		scopeEpoch,
		serverLedger: options.serverLedger,
		scope,
		admissionError: () => verificationError,
		pauseReason: () =>
			closed || options.pending
				? 'scope'
				: !durablePrepared || provisionalPreparation
					? 'preparing'
					: !evidenceReady || !canPublish(client)
						? 'confirming'
						: 'none',
		transportConnecting: () => {
			const connection = client.connectionState?.()
			return (
				platformOnline() && connection?.connectionCount === 0 && connection.connectionRetries === 0
			)
		},
		transportOnline: () =>
			platformOnline() && (client.connectionState?.().isWebSocketConnected ?? true),
		online: () =>
			verificationError === undefined &&
			durablePrepared &&
			!provisionalPreparation &&
			!options.pending &&
			evidenceReady &&
			canPublish(client) &&
			platformOnline() &&
			(client.connectionState?.().isWebSocketConnected ?? true),
		execute: (ref, args) => {
			if (!client.mutation)
				return Promise.reject(new SyncError('Convex client has no mutation method'))
			return client.mutation(ref, args)
		},
		ledger: (action) => ledger.run('queue', 'queue', undefined, action),
		onRejected: (cause) => {
			if (options.isSessionRefusal?.(cause) ?? sessionRefusal(cause)) queue.hold('mutation')
		},
		canPrepare: (targets) => targets.every((id) => [...sources].some((source) => source.id === id)),
		onUncertain: options.onUncertain,
		...options.writes,
	})

	function deny(identity: string, error: unknown, publish = true, durable = true, plain = false) {
		const announce = !fence.has(identity)
		denyClientQueryReceipts(client, identity)
		fence.deny(identity)
		const marking = durable
			? ledger.run('mark:' + identity, 'invalidation', undefined, () =>
					plain ? store.markPlain(identity, origin) : store.mark([identity], false),
				)
			: undefined
		for (const s of sources) if (s.refusal === identity) s.stop(error, true)
		if (publish && announce) broadcast(identity, 'invalidate', plain)
		if (marking)
			void enqueue('refuse:' + identity, 'invalidation', () =>
				store.finishRefusal(identity, marking),
			).catch(() => {})
	}
	const unpeer = channel?.subscribe((message) => {
		if (!validInvalidation(message, scope) || message.origin === origin) return
		if (message.kind === 'queue') return
		if (message.kind === 'retire') {
			const retire = (epoch: number) => {
				if (message.epoch <= epoch) return
				// Fence synchronously once bound; the retiring host owns durable cleanup.
				retireSession(new ScopeRetiredError(message.storageReplaced === true))
			}
			if (boundEpoch !== undefined) retire(boundEpoch)
			else void scopeEpoch.then(retire).catch(() => {})
			return
		}
		if (message.kind === 'recover') {
			for (const source of sources) if (source.refusal === message.identity) source.recover()
			return
		}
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
		if (identity) {
			const fresh = !fence.has(identity)
			deny(identity, Object.assign(restoredRefusalError(), { message: 'Access refused by a peer' }), false, !message.refresh)
			if (message.kind === 'invalidate' && message.refresh && fresh)
				for (const source of sources) if (source.refusal === identity) source.recover()
		}
	})
	let confirming = false
	let confirmation: Promise<void> | undefined
	function confirmPreparation() {
		if (!closed && (provisionalPreparation || dormant()) && !confirming && canPublish(client)) {
			confirming = true
			confirmation = Promise.all([
				persistence.prepared,
				scopeEpoch.catch((cause) => {
					if (cause instanceof ScopeRetiredError) retireSession(cause)
					if (!dormant()) throw cause
				}),
			]).then(() => {
				if (!closed && canPublish(client)) return options.onConfirmed?.()
				else confirming = false
			})
			void confirmation.catch(() => {})
		}
		return confirmation
	}
	const connectionChanged = () => {
		confirmPreparation()
		queue.changed()
		for (const source of sources) source.connection()
	}
	const unconnection = client.subscribeToConnectionState?.(connectionChanged)
	const unplatform = subscribePlatformOnline(connectionChanged)
	const unclientError = subscribeClientError(client, () => {
		for (const source of sources) source.notify()
	})
	ledger.subscribe(() => {
		const cause = ledger.error()
		if (cause instanceof ScopeRetiredError) retireSession(cause)
		for (const source of sources) source.notify()
	})
	function retireSession(cause: ScopeRetiredError) {
		if (closed) return
		verificationError = cause
		if (dormant()) {
			queue.changed()
			confirmPreparation()
			return
		}
		void close(cause).catch(() => {})
		queue.changed()
		options.onRetired?.(cause)
	}

	function dormant() {
		return (
			options.deferRetired?.() &&
			boundEpoch === undefined &&
			verificationError instanceof ScopeRetiredError
		)
	}
	async function purge(publish = true) {
		persistence.start()
		queue.beginPurge()
		for (const s of sources) s.stop(new SyncError('Collection scope purged'), false, publish)
		const marking = ledger.run('purge-mark', 'purge', undefined, () => store.mark([null], false))
		if (publish) broadcast(null)
		const work = () =>
			enqueue('purge', 'purge', async () => {
				await marking
				await store.purge(false)
				await queue.purge()
				fence.clear()
				acks.clear()
			})
		// Only the host's own call may erase a store this code cannot read; a peer's notice may not.
		const result = publish ? await eraseOnProtocolMismatch(persistence.adapter, work) : await work()
		if (result?.storageErased) {
			await queue.purge(result)
			fence.clear()
			acks.clear()
		}
		return result
	}
	function close(retirement?: ScopeRetiredError) {
		if (closing) return closing
		const ending = deferred<void>()
		closing = ending.promise
		closed = true
		const errors: unknown[] = []
		const attempt = (action: () => void, code = 'SESSION_CLOSE_FAILED') => {
			try {
				action()
			} catch (cause) {
				const error = normalizeError(cause, code)
				teardownErrors.push(error)
				errors.push(error)
			}
		}
		attempt(() => journal.cancel(undefined, retirement ?? new SyncError('Collection is closed')))
		attempt(() => persistence.cancelUnused())
		attempt(() => unpeer?.(), 'CHANNEL_UNSUBSCRIBE_FAILED')
		attempt(() => unconnection?.())
		attempt(unplatform)
		attempt(unclientError)
		for (const s of sources)
			attempt(() =>
				s.stop(
					retirement ?? new SyncError('Collection is closed'),
					false,
					false,
					retirement?.storageReplaced,
				),
			)
		void (async () => {
			try {
				await queue.close(retirement?.storageReplaced ? undefined : retirement)
			} catch (cause) {
				if (!persistence.preparationFailed && !(cause instanceof ScopeRetiredError))
					errors.push(normalizeError(cause, 'SESSION_CLOSE_FAILED'))
			}
			if (!persistence.preparationFailed) {
				try {
					await ledger.wait(undefined, (cause) => cause instanceof ScopeRetiredError)
				} catch (cause) {
					errors.push(cause)
				}
			}
			attempt(onClose)
			if (errors.length) throw errors[0]
		})().then(ending.resolve, ending.reject)
		return closing
	}
	return {
		clientError: () => clientError(client),
		checkActive,
		confirm: confirmPreparation,
		// The journal enforces each edited collection's refusal permit separately.
		canPredict: () =>
			!closed && boundEpoch !== undefined && !(options.pending && options.hidePendingRows),
		retirementError: () => verificationError ?? ledger.error(),
		start: persistence.start,
		prepared: persistence.prepared,
		get durablePrepared() {
			return durablePrepared
		},
		journal,
		serverLedger: !!options.serverLedger,
		auth: options.auth !== false,
		queue,
		rowKeys,
		collections,
		get closed() {
			return closed
		},
		sources,
		ledger,
		store,
		fence,
		deny,
		enqueue,
		online: () => platformOnline() && (client.connectionState?.().isWebSocketConnected ?? true),
		get awaitingEvidence() {
			return !canAdmit(client)
		},
		display(permit: ReturnType<typeof fence.acquire>) {
			if (!('close' in options.client)) return this.grant(permit)
			confirmPreparation()
			return (
				!closed &&
				boundEpoch !== undefined &&
				!(options.pending && options.hidePendingRows) &&
				permit.current() &&
				canPublish(client) &&
				((fence.loaded && !fence.has(permit.key)) || canAcknowledge(client))
			)
		},
		grant(permit: ReturnType<typeof fence.acquire>) {
			confirmPreparation()
			if (dormant()) return false
			if ('close' in options.client && !durablePrepared) return false
			if (provisionalPreparation && options.onConfirmed && canPublish(client)) return false
			if (options.pending && options.hidePendingRows) return false
			if (!canPublish(client)) return false
			// Identity/resync evidence can become usable again without a transport
			// change or a changed query value. Every grant must wake the current queue.
			if (canAcknowledge(client)) evidenceReady = true
			queue.changed()
			const recoveringRefusal = fence.has(permit.key)
			const needed = fence.has(permit.key) || !fence.loaded || store.needsGrant(permit.key)
			if (!canAcknowledge(client)) return !needed && permit.allows()
			if (!permit.grant()) return false
			clearDeniedQueryReceipts(client, permit.key)
			if (needed) {
				const acknowledge = store.grantAcknowledgement(permit.key)
				const ack = {
					recovery: recoveringRefusal || acks.get(permit.key)?.recovery === true,
					allows: permit.allows,
					async complete() {
						if (!(await acknowledge())) return
						if (ack.recovery && acks.get(permit.key) === ack && ack.allows() && !closed) {
							// A peer may own a newer durable marker for this same refusal.
							// Request its own answer even when our conditional acknowledgement
							// preserves that marker; the notification never grants access.
							ack.recovery = false
							broadcast(permit.key, 'recover')
						}
					},
				}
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
		retry,
		async verify() {
			persistence.start()
			await persistence.prepared
			try {
				await scopeEpoch
			} catch (cause) {
				if (cause instanceof ScopeRetiredError) retireSession(cause)
				if (!dormant()) throw cause
				confirmPreparation()
				return
			}
			if (ledger.error()) await retry()
			await ledger.run('verify', 'load', undefined, async () => {
				try {
					await adapter.pending(scope)
					verificationError = undefined
				} catch (cause) {
					if (cause instanceof ScopeRetiredError) retireSession(cause)
					if (!persistence.preparationFailed && !(cause instanceof ScopeRetiredError))
						verificationError =
							cause instanceof Error
								? cause
								: new SyncError('Scope storage verification failed', { cause })
					throw cause
				} finally {
					queue.changed()
				}
			})
			await Promise.all([scopeEpoch, fence.ready, store.flush(), queue.flush()])
			await checkActive()
		},
		closeAfterRetry: async () => {
			// Keep terminal close's original outcome; a scope retry may repair durability,
			// but cannot repair a failed resource teardown.
			await close().catch(() => {})
			if (teardownErrors.length) throw teardownErrors[0]
			if (!persistence.preparationFailed)
				await ledger.wait(undefined, (cause) => cause instanceof ScopeRetiredError)
		},
		close,
	}
	async function retry() {
		if (verificationError instanceof ScopeRetiredError) throw verificationError
		if (persistence.preparationFailed || persistence.cancelled) return
		persistence.start()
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
		verificationError = undefined
		queue.changed()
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

/** Retain SDK watches only while replacing the scope-owned observers. */
function retainedSubscriptions(client: KitClient) {
	let holding = false
	const entries = new Map<
		string,
		{
			stop(): void
			evidence: object | undefined
			ref: Query
			args: DefaultFunctionArgs
			listeners: Set<{
				receive(result: unknown): void
				fail(error: unknown): void
			}>
		}
	>()
	const sweep = () => {
		for (const [key, entry] of entries)
			if (!entry.listeners.size) {
				entry.stop()
				entries.delete(key)
			}
	}
	return {
		refusalState: (_identity: string): boolean | undefined => undefined,
		resetReceipts() {
			for (const entry of entries.values())
				entry.evidence = queryEvidence(client, entry.ref, entry.args)
		},
		receipt(ref: Query, args: DefaultFunctionArgs): { evidence: object | undefined } | undefined {
			return entries.get(getFunctionName(ref) + '\n' + encode(args))
		},
		hold() {
			holding = true
		},
		settle() {
			holding = false
			sweep()
		},
		close() {
			holding = false
			for (const entry of entries.values()) entry.stop()
			entries.clear()
		},
		subscribe(
			ref: Query,
			args: DefaultFunctionArgs,
			receive: (result: unknown) => void,
			fail: (error: unknown) => void,
		) {
			const key = getFunctionName(ref) + '\n' + encode(args)
			let entry = entries.get(key)
			const listener = { receive, fail }
			if (!entry) {
				const listeners = new Set([listener])
				entry = { listeners, stop: () => {}, evidence: queryEvidence(client, ref, args), ref, args }
				entries.set(key, entry)
				entry.stop = subscribe(
					client,
					ref,
					args,
					checkedPublication(
						(value) => {
							for (const observer of listeners) observer.receive(value)
						},
						() => {
							const checks = [...listeners]
								.map((observer) => publicationCheck(observer.receive))
								.filter((value) => value !== undefined)
							return checks.length ? Promise.all(checks).then(() => {}) : undefined
						},
					),
					(error) => {
						for (const observer of listeners) observer.fail(error)
					},
				)
			} else {
				entry.listeners.add(listener)
				recheckClient(client)
			}
			const owned = entry
			return () => {
				owned.listeners.delete(listener)
				if (!holding) sweep()
			}
		},
	}
}
