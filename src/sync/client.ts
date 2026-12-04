import { normalizeError } from '../normalize-error'
import { WriteOutcomeUnknownError } from './receipt'
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- The client boundary preserves SDK lifecycle provenance independently of server error text. */
import type { KitClient } from './collection'
import { getFunctionName, type FunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { convexToJson, type JSONValue, type Value } from 'convex/values'

/** Created only at the local SDK boundary, never inferred from a server's message. */
export class LocalClientError extends Error {
	readonly code: string
	constructor(
		message: string,
		code: string | ErrorOptions = 'LOCAL_CLIENT_ERROR',
		options?: ErrorOptions,
	) {
		super(message, typeof code === 'string' ? options : code)
		this.code = typeof code === 'string' ? code : 'LOCAL_CLIENT_ERROR'
		this.name = 'LocalClientError'
	}
}
/** Normalize query failures while preserving typed lifecycle provenance. */
export function stateError(cause: unknown): Error & { code: string } {
	return normalizeError(cause)
}
const closeListeners = new WeakMap<KitClient, Set<() => void>>()
const closedClients = new WeakSet<KitClient>()
const clientErrors = new WeakMap<
	KitClient,
	{
		error?: LocalClientError
		reconciliations: Map<object, LocalClientError>
		listeners: Set<() => void>
	}
>()
/** Shared socket failures are observable independently of any one query's refusal. */
export function subscribeClientError(client: KitClient, listener: () => void) {
	const state = clientErrors.get(client)!
	state.listeners.add(listener)
	return () => {
		state.listeners.delete(listener)
	}
}
export const clientError = (client: KitClient) => {
	const state = clientErrors.get(client)
	return state?.error ?? state?.reconciliations.values().next().value
}
/** Observe terminal SDK ownership, independently of connection/reconnect state. */
export function subscribeClientClose(client: KitClient, listener: () => void): () => void {
	if (closedClients.has(client)) {
		queueMicrotask(listener)
		return () => {}
	}
	const listeners = closeListeners.get(client)
	listeners?.add(listener)
	return () => {
		listeners?.delete(listener)
	}
}
const queryEvidenceReaders = new WeakMap<
	KitClient,
	(ref: FunctionReference<'query'>, args: DefaultFunctionArgs) => object | undefined
>()
/** Native result identity changes only when the server replaces this query's answer. */
export const queryEvidence = (
	client: KitClient,
	ref: FunctionReference<'query'>,
	args: DefaultFunctionArgs,
) => queryEvidenceReaders.get(client)?.(ref, args)
// A refusal outlives every kit/collection using the same SDK client.
const deniedQueryReceipts = new WeakMap<
	KitClient,
	Map<
		string,
		Map<
			string,
			{ ref: FunctionReference<'query'>; args: DefaultFunctionArgs; evidence: object | undefined }
		>
	>
>()
export const deniedQueryReceipt = (
	client: KitClient,
	identity: string,
	args: DefaultFunctionArgs,
) => deniedQueryReceipts.get(client)?.get(identity)?.get(receiptArgs(args))
export function denyQueryReceipt(
	client: KitClient,
	identity: string,
	ref: FunctionReference<'query'>,
	args: DefaultFunctionArgs,
) {
	const scopes = deniedQueryReceipts.get(client)!
	let queries = scopes.get(identity)
	if (!queries) scopes.set(identity, (queries = new Map()))
	queries.set(receiptArgs(args), { ref, args, evidence: queryEvidence(client, ref, args) })
}
/** A new refusal replaces prior receipts even while their collections are released. */
export function denyClientQueryReceipts(client: KitClient, identity: string) {
	for (const receipt of deniedQueryReceipts.get(client)?.get(identity)?.values() ?? [])
		receipt.evidence = queryEvidence(client, receipt.ref, receipt.args)
}
export function clearDeniedQueryReceipts(client: KitClient, identity: string) {
	deniedQueryReceipts.get(client)?.delete(identity)
}
type Read = (
	ref: FunctionReference<'query'>,
	args: DefaultFunctionArgs,
	signal?: AbortSignal,
) => Promise<Value>
const reads = new WeakMap<KitClient, Read>()
/** Owner cancellation is independent of closing a shared SDK client. */
export function ownedQuery(
	client: KitClient,
	ref: FunctionReference<'query'>,
	args: DefaultFunctionArgs,
	signal: AbortSignal,
) {
	clientBoundary(client)
	return reads.get(client)!(ref, args, signal).then((value) => {
		if (signal.aborted) throw new LocalClientError('The query owner is closed')
		return value
	})
}
const publicationChecks = new WeakMap<Function, () => Promise<void> | undefined>()
/** Keep the durable lifetime check inside the native callback's evidence context. */
export function checkedPublication<T extends (value: never) => void>(
	receive: T,
	check: () => Promise<void> | undefined,
): T {
	publicationChecks.set(receive, check)
	return receive
}
export const publicationCheck = (receive: Function) => publicationChecks.get(receive)?.()

const boundaries = new WeakMap<KitClient, Map<boolean, KitClient>>()
const boundaryClients = new WeakSet<KitClient>()
const clientRechecks = new WeakMap<KitClient, () => void>()
/** Retry cached delivery after a collection's durable refusal metadata loads. */
export const recheckClient = (client: KitClient) => clientRechecks.get(client)?.()
/** One attempt per refused query, shared by lazy display and attached engines. */
const recoveries = new WeakMap<KitClient, Map<string, ReturnType<typeof recoveryGuard>>>()
export function refusalRecovery(client: KitClient, identity: string, retry?: () => void) {
	let queries = recoveries.get(client)
	if (!queries) recoveries.set(client, (queries = new Map()))
	const entries = queries
	const shared = queryRestarts.has(client)
	let recovery = shared ? entries.get(identity) : undefined
	if (!recovery) {
		recovery = recoveryGuard(client)
		if (shared) entries.set(identity, recovery)
	}
	const current = recovery
	current.owners++
	const onRetry = retry ? () => retry() : undefined
	if (onRetry) current.retries.add(onRetry)
	let released = false
	return {
		refuse: current.refuse,
		accept: current.accept,
		request: current.request,
		failed: current.failed,
		attempt: current.attempt,
		release() {
			if (released) return
			released = true
			if (onRetry) current.retries.delete(onRetry)
			if (--current.owners === 0) {
				current.accept()
				current.dispose()
				if (entries.get(identity) === current) entries.delete(identity)
			}
		},
	}
}

const queryRestarts = new WeakMap<KitClient, () => void>()
const restarting = new WeakSet<object>()
/** Reconnect deduplicated native queries without trusting their cached results. */
export const restartClientQueries = (client: KitClient): boolean => {
	const restart = queryRestarts.get(client)
	if (!restart) return false
	restart()
	return true
}
const publications = new WeakMap<KitClient, () => boolean>()
const admissions = new WeakMap<KitClient, () => boolean>()
const admissionIdentities = new WeakMap<KitClient, () => number | undefined>()
const identityFacts = new WeakMap<
	KitClient,
	() => { applied: number; version: number; authenticated: boolean }
>()
const appliedIdentities = new WeakMap<object, { applied: number; listeners: Set<() => void> }>()
/** Monotonic applied-token history also survives SDK version resets on reconnect. */
export const admissionFacts = (client: KitClient) => identityFacts.get(client)?.()
/** Offline admission may retain a confirmed identity, but never bless an applied new token. */
export const canAdmit = (client: KitClient) => admissions.get(client)?.() ?? true
/** Capture identity for memory-only admissions that must wait for scope activation. */
export const admissionIdentity = (client: KitClient) =>
	admissionIdentities.get(client)?.() ?? (admissions.has(client) ? undefined : 0)
/** Display needs a confirmed viewer, but may include a native optimistic overlay. */
export const canPublish = (client: KitClient) => publications.get(client)?.() ?? true
const acknowledgements = new WeakMap<KitClient, () => boolean>()
/** A local SDK overlay must not clear a durable query refusal. */
export const canAcknowledge = (client: KitClient) => acknowledgements.get(client)?.() ?? true
/** Defer all source snapshots while native mutations may own SDK overlays. */
export function mutationsInFlight(client: KitClient) {
	try {
		const state = client.connectionState?.()
		return state?.inflightMutations !== undefined
			? state.inflightMutations > 0
			: (state?.hasInflightRequests ?? false)
	} catch {
		return true
	}
}
const warnedScopes = new WeakSet<KitClient>()
/** Diagnose only identity disagreement already visible to the supported evidence protocol. */
export function warnUnconfirmedScope(client: KitClient) {
	if (process.env.NODE_ENV === 'production' || warnedScopes.has(client)) return
	const sync = nativeSync(client)
	if (sync && sync.state.identityVersion !== sync.remoteQuerySet.version.identity) {
		warnedScopes.add(client)
		console.warn(
			'cvx-kit: the viewer identity is not confirmed; use scope: null until the host confirms authentication',
		)
	}
}
type NativeTimestamp = { lessThanOrEqual(other: NativeTimestamp): boolean }
type NativeRequest = {
	message: { type: string; requestId: number; udfPath: string }
	status: { status: string; ts?: NativeTimestamp }
}
type NativeSync = {
	nextRequestId: number
	requestManager: {
		inflightRequests: Map<number, NativeRequest>
		removeCompleted(timestamp: NativeTimestamp): Map<number, unknown>
	}
	notifyOnQueryResultChanges(completed: Map<number, unknown>): void
	webSocketManager?: { stop(): Promise<void>; tryRestart(): void }

	hasSyncedPastLastReconnect(): boolean
	addOnTransitionHandler(listener: () => void): () => void
	state: {
		hasSyncedPastLastReconnect?(): boolean
		identityVersion: number
		auth?: { tokenType?: string; value?: unknown }
		setAuth?: (...args: never[]) => void
		setAdminAuth?: (...args: never[]) => void
		clearAuth?: (...args: never[]) => void
		hasAuth?(): boolean
		queryId(name: string, args: DefaultFunctionArgs): number | null
	}
	remoteQuerySet: {
		timestamp(): NativeTimestamp
		version: { identity: number }
		remoteQueryResults(): Map<number, { success: boolean; value?: Value }>
	}
}
/** Current blank native state, not a lifetime history or completion of token fetching. */
export function freshClient(client: KitClient): boolean {
	if (!('close' in client)) return false
	try {
		const sync = nativeSync(client)
		const connections = client.connectionState?.().connectionCount
		return (
			!!sync &&
			// Reconnect resets identity versions; only the initial connection is evidence.
			(connections === 0 || connections === 1) &&
			sync.state.identityVersion === 0 &&
			sync.remoteQuerySet.version.identity === 0 &&
			// While paused, the SDK can apply a token without incrementing its version.
			sync.state.hasAuth?.() === false &&
			sync.remoteQuerySet.remoteQueryResults().size === 0
		)
	} catch {
		return false
	}
}

/** Initial offline admission survives the SDK applying its first token while paused. */
export function freshAdmission(client: KitClient): boolean {
	if (freshClient(client)) return true
	if (!('close' in client)) return false
	try {
		const sync = nativeSync(client)
		const connection = client.connectionState?.()
		return (
			!!sync &&
			connection?.connectionCount === 0 &&
			connection.isWebSocketConnected === false &&
			sync.state.identityVersion === 0 &&
			sync.remoteQuerySet.version.identity === 0 &&
			sync.remoteQuerySet.remoteQueryResults().size === 0
		)
	} catch {
		return false
	}
}

/** Observe SDK evidence and lifetime without changing the app's mutation path. */
export function clientBoundary(client: KitClient, auth = true): KitClient {
	if (boundaryClients.has(client)) return client
	const previous = boundaries.get(client)?.get(auth)
	if (previous) return previous
	const failures = clientErrors.get(client) ?? {
		error: undefined,
		reconciliations: new Map<object, LocalClientError>(),
		listeners: new Set<() => void>(),
	}
	clientErrors.set(client, failures)
	const native = 'close' in client && typeof client.close === 'function'
	let closed = 'closed' in client && client.closed === true
	let sync = native && !closed ? nativeSync(client) : undefined
	if (sync && !appliedIdentities.has(sync.state)) {
		const history = { applied: sync.state.hasAuth?.() ? 1 : 0, listeners: new Set<() => void>() }
		appliedIdentities.set(sync.state, history)
		for (const name of ['setAuth', 'setAdminAuth', 'clearAuth'] as const) {
			const apply = sync.state[name]
			if (typeof apply !== 'function') continue
			sync.state[name] = function (this: NativeSync['state'], ...args: never[]) {
				const previous = this.auth?.tokenType === 'User' ? this.auth.value : undefined
				const result = apply.apply(this, args)
				// Re-applying one viewer's token (a second setAuth or an SDK refresh) is not a new identity.
				if (name !== 'setAuth' || !sameViewerToken(previous, args[0])) ++history.applied
				// oxlint-disable-next-line unicorn/no-useless-spread -- A callback may register another observer during dispatch.
				for (const listener of [...history.listeners]) {
					try {
						listener()
					} catch {
						/* Observers cannot prevent native authentication. */
					}
				}
				return result
			}
		}
	}
	let unsupported = native && !closed && !sync
	let notifyingSafe = true,
		notifyingVisible = true
	const closers = new Set<() => void>(),
		rechecks = new Set<() => void>(),
		authListeners = new Set<() => void>()
	const closedError = () => new LocalClientError('The query owner or Convex client is closed')
	const unsupportedError = () =>
		new LocalClientError('The installed Convex SDK is unsupported for fresh reads')
	const eligible = (
		ref?: Parameters<typeof getFunctionName>[0],
		args: DefaultFunctionArgs = {},
		authoritative = true,
	) => {
		if (closed || unsupported) return false
		if (!native) return true
		// An empty first connection can report synced before any server evidence exists.
		if (freshClient(client)) return false
		try {
			const base = nativeSync(client)
			if (!base) {
				unsupported = true
				return false
			}
			const state = client.connectionState!()
			return (
				(!auth || (base.state.hasAuth?.() === true && base.state.identityVersion > 0)) &&
				state.isWebSocketConnected &&
				((!authoritative && base.state.hasSyncedPastLastReconnect?.()) ||
					base.hasSyncedPastLastReconnect()) &&
				base.state.identityVersion === base.remoteQuerySet.version.identity &&
				(!authoritative ||
					(!mutationsInFlight(client) &&
						(!ref ||
							base.remoteQuerySet
								.remoteQueryResults()
								.has(base.state.queryId(getFunctionName(ref), args)!))))
			)
		} catch {
			unsupported = true
			return false
		}
	}
	let confirmedIdentity: number | undefined, confirmedApplied: number | undefined
	const confirmAdmission = () => {
		const base = native && nativeSync(client)
		if (base && eligible(undefined, {}, false)) {
			confirmedIdentity = base.state.identityVersion
			confirmedApplied = appliedIdentities.get(base.state)?.applied
		}
	}
	confirmAdmission()
	const canEnqueue = () => {
		if (!native) return !closed
		const base = nativeSync(client)
		if (closed || unsupported || !base) return false
		const applied = appliedIdentities.get(base.state)?.applied
		return (
			(!auth || (base.state.hasAuth?.() === true && base.state.identityVersion > 0)) &&
			confirmedApplied !== undefined &&
			confirmedApplied === applied
		)
	}
	const recheck = () => {
		canEnqueue()
		for (const check of rechecks) check()
	}
	const authChanged = () => {
		if (closed) return
		recheck()
		// oxlint-disable-next-line unicorn/no-useless-spread -- Dispatch only to observers present when authentication changed.
		for (const listener of [...authListeners]) {
			try {
				listener()
			} catch {
				/* One observer cannot hide authentication changes from another. */
			}
		}
	}
	const authHistory = sync && appliedIdentities.get(sync.state)
	authHistory?.listeners.add(authChanged)
	let releaseConnection: (() => void) | undefined, releaseTransitions: (() => void) | undefined
	if (!closed) {
		try {
			releaseConnection = client.subscribeToConnectionState?.(recheck)
			releaseTransitions = sync?.addOnTransitionHandler(() => {
				confirmAdmission()
				recheck()
			})
		} catch {
			unsupported = native
			sync = undefined
		}
	}
	if ('close' in client && typeof client.close === 'function') {
		const close = client.close
		client.close = function (this: unknown, ...args: unknown[]) {
			if (!closed) {
				closed = true
				closedClients.add(client)
				closedClients.add(boundary)
				authHistory?.listeners.delete(authChanged)
				authListeners.clear()
				const dispose = [releaseConnection, releaseTransitions, ...closers]
				closers.clear()
				rechecks.clear()
				for (const stop of dispose) {
					try {
						stop?.()
					} catch {
						/* Observers cannot prevent native close. */
					}
				}
			}
			return close.apply(this, args)
		}
	}
	const denied = deniedQueryReceipts.get(client) ?? new Map()
	deniedQueryReceipts.set(client, denied)
	const boundary: KitClient = {
		onUpdate(ref, args, receive, fail) {
			if (closed) {
				queueMicrotask(() => fail?.(closedError()))
				return subscription(() => {})
			}
			let active = true,
				pending = false,
				revision = 0
			let release = () => {},
				current: (() => Value | undefined) | undefined
			const stop = subscription(() => {
				active = false
				pending = false
				closers.delete(onClose)
				rechecks.delete(schedule)
				release()
			})
			const onClose = () => {
				if (!active) return
				try {
					stop()
				} finally {
					fail?.(closedError())
				}
			}
			const publish = (send: () => void) => {
				if (!active || closed) return
				const previousSafe = notifyingSafe,
					previousVisible = notifyingVisible
				notifyingVisible = eligible(ref, args, false)
				notifyingSafe = eligible(ref, args)
				try {
					send()
				} finally {
					notifyingSafe = previousSafe
					notifyingVisible = previousVisible
				}
			}
			const notify = () => {
				pending = false
				if (!active || closed || !current) return
				try {
					const value = current()
					if (value === undefined) return
					const check = publicationCheck(receive)
					if (!check) publish(() => receive(value))
					else {
						const captured = revision
						void check
							.then(
								() => {
									if (!active || closed || captured !== revision) return
									// Read again after storage; never replay a buffered old SDK value.
									const latest = current!()
									if (latest !== undefined) publish(() => receive(latest))
								},
								(cause) => {
									if (active && !closed && captured === revision)
										fail?.(new LocalClientError('Scope authority could not be read', { cause }))
								},
							)
							.catch((error) => {
								if (active && !closed && captured === revision) fail?.(error)
							})
					}
				} catch (error) {
					// A cached refusal belongs to the last confirmed identity. Wait for
					// this subscription's evidence before denying a newly opened scope.
					if (eligible(ref, args, false)) publish(() => fail?.(stateError(error)))
				}
			}
			function schedule() {
				++revision
				if (!active || closed || pending) return
				pending = true
				// Native optimistic callbacks precede mutation registration. Read the current
				// value and apply the same evidence rule after synchronous SDK dispatch.
				queueMicrotask(notify)
			}
			function answer() {
				// Publish a proven server value in its SDK callback. Optimistic callbacks
				// can precede mutation registration; their overlays must use the deferred path.
				try {
					const base = nativeSync(client)
					const result = base?.remoteQuerySet
						.remoteQueryResults()
						.get(base.state.queryId(getFunctionName(ref), args)!)
					if (
						publicationChecks.has(receive) &&
						current &&
						result?.success &&
						result.value === current() &&
						eligible(ref, args)
					) {
						++revision
						notify()
						return
					}
				} catch {
					// Refusal and unsupported getters retain the existing checked error path.
				}
				schedule()
			}

			closers.add(onClose)
			try {
				if ('onUpdate' in client) {
					const watch = client.onUpdate(
						ref,
						args,
						(value) => (native ? answer() : publish(() => receive(value))),
						(error) => (native ? schedule() : publish(() => fail?.(stateError(error)))),
					)
					release = watch
					if (native) {
						if (typeof watch.getCurrentValue !== 'function') throw unsupportedError()
						current = () => watch.getCurrentValue()
					}
				} else {
					const watch = client.watchQuery(ref, args)
					current = () => watch.localQueryResult()
					release = watch.onUpdate(native ? answer : notify)
				}
				if (!active) release()
				else if (native) {
					rechecks.add(schedule)
					schedule()
				} else if (current) notify()
				return stop
			} catch (error) {
				stop()
				throw closed ? closedError() : error
			}
		},
		connectionState: () =>
			closed
				? { isWebSocketConnected: false }
				: (client.connectionState?.() ?? { isWebSocketConnected: true }),
	}
	if (client.query) {
		const read: Read = (ref, args, signal) =>
			new Promise((resolve, reject) => {
				if (closed || signal?.aborted) {
					reject(closedError())
					return
				}
				eligible() // Validate native internals, including compatibility changes after binding.
				if (unsupported) {
					reject(unsupportedError())
					return
				}
				let release: (() => void) | undefined,
					settled = false
				const finish = (complete: () => void) => {
					if (settled) return
					settled = true
					closers.delete(cancel)
					signal?.removeEventListener('abort', cancel)
					try {
						complete()
					} finally {
						release?.()
					}
				}
				const fail = (error: unknown) => finish(() => reject(error))
				const cancel = () => fail(closedError())
				closers.add(cancel)
				signal?.addEventListener('abort', cancel, { once: true })
				if (!native) {
					try {
						client.query!(ref, args).then((value) => finish(() => resolve(value)), fail)
					} catch (error) {
						fail(error)
					}
					return
				}
				const accept = (complete: () => void) => {
					if (eligible(ref, args)) finish(complete)
					else if (unsupported) fail(unsupportedError())
				}
				try {
					release =
						'onUpdate' in boundary
							? boundary.onUpdate(
									ref,
									args,
									(value) => accept(() => resolve(value)),
									(error) =>
										error instanceof LocalClientError ? fail(error) : accept(() => reject(error)),
								)
							: undefined
					if (settled) release?.()
				} catch (error) {
					fail(error)
				}
			})
		// SAFETY: native refs determine the return type; values cross this boundary unchanged.
		boundary.query = read as NonNullable<KitClient['query']>
		reads.set(client, read)
		reads.set(boundary, read)
	}
	deniedQueryReceipts.set(boundary, denied)
	const recovery = recoveries.get(client) ?? new Map()
	recoveries.set(client, recovery)
	recoveries.set(boundary, recovery)
	closeListeners.set(client, closers)
	closeListeners.set(boundary, closers)
	if (closed) {
		closedClients.add(client)
		closedClients.add(boundary)
	}
	if (client.mutation) {
		const mutation = client.mutation.bind(client)
		boundary.mutation = (ref, args) =>
			new Promise((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout> | undefined
				let reconciliation: object | undefined
				const report = (cause: unknown) => {
					reconciliation ??= {}
					const error = new LocalClientError(
						'Failed to reconcile a completed native mutation',
						'NATIVE_RECONCILIATION_FAILED',
						{ cause },
					)
					if (!failures.reconciliations.has(reconciliation)) {
						failures.reconciliations.set(reconciliation, error)
						for (const listener of failures.listeners) {
							try {
								listener()
							} catch {
								/* Isolate host observers. */
							}
						}
					}
					return error
				}
				const clear = () => {
					if (timer) clearTimeout(timer)
					closers.delete(cancel)
					if (reconciliation && failures.reconciliations.delete(reconciliation)) {
						for (const listener of failures.listeners) {
							try {
								listener()
							} catch {
								/* Isolate host observers while publishing recovery. */
							}
						}
					}
				}
				const cancel = () => {
					clear()
					reject(
						new WriteOutcomeUnknownError(
							'The Convex client closed before its mutation result arrived; the server outcome is unknown',
						),
					)
				}
				if (closed) {
					cancel()
					return
				}
				closers.add(cancel)
				try {
					const base = native ? nativeSync(client) : undefined
					if (native && !base) {
						closers.delete(cancel)
						reject(report(new Error('The installed Convex SDK lacks native reconciliation hooks')))
						return
					}
					const id = base?.nextRequestId
					const pending = mutation(ref, args)
					const manager = base?.requestManager
					const request = id === undefined ? undefined : manager?.inflightRequests.get(id)
					reconciliation = request
					// A replayed reply can follow a transition already covering its commit.
					// Convex 1.51 only drains Completed requests on the next transition.
					// Reuse that exact drain + notification, never infer success from rows
					// or advance the SDK's timestamp from a mutation response.
					if (
						base &&
						manager &&
						Number.isSafeInteger(id) &&
						request?.message.type === 'Mutation' &&
						request.message.requestId === id &&
						request.message.udfPath === getFunctionName(ref)
					) {
						const inspect = () => {
							if (closed) return
							try {
								if (nativeSync(client) !== base || base.requestManager !== manager)
									throw new Error('The installed Convex SDK lacks native reconciliation hooks')
								if (manager.inflightRequests.get(id!) !== request) return
								const status = request.status
								const timestamp = base.remoteQuerySet.timestamp()
								if (typeof timestamp?.lessThanOrEqual !== 'function')
									throw new Error('The native remote timestamp is unsupported')
								if (
									status.status === 'Completed' &&
									typeof status.ts?.lessThanOrEqual !== 'function'
								)
									throw new Error('The completed native mutation timestamp is unsupported')
								if (
									status.status === 'Completed' &&
									typeof status.ts?.lessThanOrEqual === 'function' &&
									status.ts.lessThanOrEqual(timestamp)
								) {
									const completed = manager.removeCompleted(timestamp)
									if (completed.size) base.notifyOnQueryResultChanges(completed)
									return
								}
							} catch (cause) {
								report(cause)
								return
							}
							timer = setTimeout(inspect, 250)
							timer.unref?.()
						}
						timer = setTimeout(inspect, 250)
						timer.unref?.()
						// A host override can return its own promise without allocating an SDK request.
						// Only an actual allocation with an incompatible identity is a replay failure.
					} else if (native && (base?.nextRequestId !== id || request))
						report(new Error('The native mutation request identity is unsupported'))
					pending.then(resolve, reject).finally(clear)
				} catch (cause) {
					clear()
					reject(cause)
				}
			})
	}
	if (native) {
		const evidence = (ref: FunctionReference<'query'>, args: DefaultFunctionArgs) => {
			const base = nativeSync(client)
			return base?.remoteQuerySet
				.remoteQueryResults()
				.get(base.state.queryId(getFunctionName(ref), args)!)
		}
		queryEvidenceReaders.set(client, evidence)
		queryEvidenceReaders.set(boundary, evidence)
	}
	if (native) {
		const restart = () => {
			const base = nativeSync(client)
			const manager = base?.webSocketManager
			if (
				closed ||
				!base ||
				restarting.has(base) ||
				typeof manager?.stop !== 'function' ||
				typeof manager.tryRestart !== 'function'
			)
				return
			restarting.add(base)
			// This socket refreshes every refused query, including ones whose peers
			// announce recovery later while their own answers are still pending.
			for (const recovery of recoveries.get(client)?.values() ?? []) recovery.attempt()
			// A new socket discards RemoteQuerySet, reauthenticates and reissues all queries,
			// including queries kept subscribed by a consumer outside this kit.
			void (async () => {
				const errors: unknown[] = []
				try {
					await manager.stop()
				} catch (cause) {
					errors.push(cause)
				}
				try {
					if (!closed) manager.tryRestart()
				} catch (cause) {
					errors.push(cause)
				} finally {
					restarting.delete(base)
				}
				failures.error = errors.length
					? new LocalClientError(
							'Failed to refresh the shared Convex socket',
							'SOCKET_RESTART_FAILED',
							{ cause: new AggregateError(errors) },
						)
					: undefined
				for (const listener of failures.listeners) {
					try {
						listener()
					} catch {
						/* A host observer cannot hide the failure from other owners. */
					}
				}
			})()
		}
		queryRestarts.set(client, restart)
		queryRestarts.set(boundary, restart)
	}
	const canDisplay = () => notifyingVisible && eligible(undefined, {}, false)
	if (auth) publications.set(client, canDisplay)
	publications.set(boundary, canDisplay)
	if (auth) admissions.set(client, canEnqueue)
	admissions.set(boundary, canEnqueue)
	const identity = () => (canEnqueue() ? (native ? confirmedIdentity : 0) : undefined)
	if (auth) admissionIdentities.set(client, identity)
	admissionIdentities.set(boundary, identity)
	const facts = () => ({
		applied: sync ? (appliedIdentities.get(sync.state)?.applied ?? -1) : native ? -1 : 0,
		version: sync?.state.identityVersion ?? 0,
		authenticated: !native || !auth || sync?.state.hasAuth?.() === true,
	})
	identityFacts.set(client, facts)
	identityFacts.set(boundary, facts)
	const canAccept = () => notifyingSafe && eligible()
	if (auth) acknowledgements.set(client, canAccept)
	acknowledgements.set(boundary, canAccept)
	if (client.subscribeToConnectionState)
		boundary.subscribeToConnectionState = (listener) => {
			if (closed) return () => {}
			const release = client.subscribeToConnectionState!(listener)
			const notifyAuth = () => {
				// SAFETY: only validated native SDK auth mutators emit this notification.
				const state = client.connectionState!() as Parameters<typeof listener>[0]
				listener(state)
			}
			authListeners.add(notifyAuth)
			const stop = () => {
				authListeners.delete(notifyAuth)
				closers.delete(stop)
				release()
			}
			closers.add(stop)
			return stop
		}
	let modes = boundaries.get(client)
	if (!modes) boundaries.set(client, (modes = new Map()))
	modes.set(auth, boundary)
	boundaryClients.add(boundary)
	clientErrors.set(boundary, failures)
	clientRechecks.set(client, recheck)
	clientRechecks.set(boundary, recheck)
	return boundary
}

/** Shared attempt state is retained only while a collection owns it. */
function recoveryGuard(client: KitClient) {
	let refused = false,
		requested = false,
		started = false,
		automatic = false,
		attempts = 0,
		exhausted = false
	let lastCycle = -Infinity
	let timer: ReturnType<typeof setTimeout> | undefined
	const retries = new Set<() => void>()
	const cancel = () => {
		if (timer) clearTimeout(timer)
		timer = undefined
	}
	// Exhaustion has no recurring timer. A real lifecycle signal can start a
	// new bounded cycle, but ordinary SDK state notifications cannot replenish it.
	const resume = (retry: boolean) => {
		if (!refused || !automatic || !exhausted || Date.now() - lastCycle < 60000) return
		lastCycle = Date.now()
		exhausted = false
		attempts = 0
		requested = false
		if (retry) for (const callback of retries) callback()
	}
	const rearm = () => resume(true)
	let connected = client.connectionState?.().isWebSocketConnected ?? false
	const offConnection = client.subscribeToConnectionState?.(() => {
		const next = client.connectionState?.().isWebSocketConnected ?? false
		const reconnected = !connected && next
		connected = next
		// The SDK already reissues subscriptions on its own reconnect.
		if (reconnected) resume(false)
	})
	const visible = () => {
		if (document.visibilityState === 'visible') rearm()
	}
	globalThis.addEventListener?.('online', rearm)
	const visibility = typeof document === 'undefined' ? undefined : document
	visibility?.addEventListener('visibilitychange', visible)
	return {
		owners: 0,
		retries,
		dispose() {
			offConnection?.()
			globalThis.removeEventListener?.('online', rearm)
			visibility?.removeEventListener('visibilitychange', visible)
		},
		refuse() {
			if (!refused) requested = false
			refused = true
		},
		accept() {
			refused = false
			requested = false
			started = automatic = false
			attempts = 0
			exhausted = false
			cancel()
		},
		request() {
			if (!refused || requested) return false
			requested = true
			return true
		},
		/** One socket refresh consumes the attempt for every refused query on it. */
		attempt() {
			if (!refused) return
			requested = true
			attempts++
			cancel()
		},
		failed(cause: unknown) {
			if (!refused) return
			if (cause !== null && typeof cause === 'object' && 'data' in cause) {
				started = true
				automatic = false
				cancel()
				return
			}
			if (!started) {
				started = automatic = true
				lastCycle = Date.now()
			}
			const delay = [1000, 5000, 30000][attempts]
			if (automatic && delay === undefined) exhausted = true
			if (!automatic || timer || delay === undefined) return
			timer = setTimeout(() => {
				timer = undefined
				if (!refused || !automatic) return
				requested = false
				for (const retry of retries) retry()
			}, delay)
			timer.unref?.()
		},
	}
}
/** Fail closed if the installed SDK no longer exposes the evidence protocol. */
function nativeSync(client: KitClient): NativeSync | undefined {
	try {
		const base = 'sync' in client ? client.sync : 'client' in client ? client.client : undefined
		if (!base || typeof base !== 'object') return
		// SAFETY: private SDK fields are runtime-validated before any evidence is accepted.
		const sync = base as NativeSync
		const state = client.connectionState?.()
		if (
			Number.isSafeInteger(sync.nextRequestId) &&
			sync.requestManager?.inflightRequests instanceof Map &&
			typeof sync.requestManager.removeCompleted === 'function' &&
			typeof sync.notifyOnQueryResultChanges === 'function' &&
			typeof sync.remoteQuerySet?.timestamp === 'function' &&
			typeof sync.hasSyncedPastLastReconnect === 'function' &&
			typeof sync.addOnTransitionHandler === 'function' &&
			typeof sync.state?.queryId === 'function' &&
			Number.isSafeInteger(sync.state.identityVersion) &&
			Number.isSafeInteger(sync.remoteQuerySet?.version?.identity) &&
			typeof sync.remoteQuerySet.remoteQueryResults === 'function' &&
			sync.remoteQuerySet.remoteQueryResults() instanceof Map &&
			typeof client.subscribeToConnectionState === 'function' &&
			(typeof state?.inflightMutations === 'number' ||
				typeof state?.hasInflightRequests === 'boolean')
		)
			return sync
	} catch {
		/* Missing/changed native internals are never affirmative evidence. */
	}
}

function subscription(release: () => void) {
	let active = true
	const once = () => {
		if (active) {
			active = false
			release()
		}
	}
	return Object.assign(once, { unsubscribe: once, getCurrentValue: () => undefined })
}

function receiptArgs(args: DefaultFunctionArgs) {
	// SAFETY: query arguments are Convex records, validated by the SDK serializer.
	return JSON.stringify(convexToJson(args as Value))
}

// A refresh changes only these claims: the token's times and id, and OIDC's per-token bindings
// to the access token, code and request. Every other claim (org_id, org_role, sid, auth_time...)
// is the viewer.
const REFRESH_CLAIMS = new Set(['iat', 'exp', 'nbf', 'jti', 'at_hash', 'c_hash', 'nonce'])

/**
 * A JWT payload without its refresh claims, as canonical JSON. Undefined unless the token has
 * three segments and its payload is strict UTF-8 JSON: a plain object with an issuer and subject,
 * no repeated key, and only numbers whose literal round-trips through a double.
 */
function viewerClaims(token: string): string | undefined {
	try {
		const parts = token.split('.')
		if (parts.length !== 3) return undefined
		const binary = atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'))
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
			Uint8Array.from(binary, (char) => char.charCodeAt(0)),
		)
		const claims: JSONValue = JSON.parse(text)
		if (!plainObject(claims) || ambiguous(text)) return undefined
		if (typeof claims.iss !== 'string' || typeof claims.sub !== 'string') return undefined
		if (!claims.iss || !claims.sub) return undefined
		return canonical(claims, REFRESH_CLAIMS)
	} catch {
		return undefined
	}
}
function plainObject(value: JSONValue): value is { [key: string]: JSONValue } {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** JSON with object keys sorted at every depth; array order is kept. */
function canonical(value: JSONValue, skip?: Set<string>): string {
	if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
	if (!plainObject(value)) return JSON.stringify(value)
	const keys = Object.keys(value).filter((key) => !skip?.has(key))
	return `{${keys
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
		.join(',')}}`
}
/**
 * Parsed JSON loses what the server can still see: JSON.parse keeps the last of a repeated key,
 * and a number literal that does not round-trip (2^53 + 1, 1e400, 0.30000000000000001, -0, 1e0)
 * names another literal's double. A payload with either is not compared.
 */
function ambiguous(json: string): boolean {
	const open: (Set<string> | undefined)[] = []
	const colon = /\s*:/y
	const number = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y
	for (let i = 0; i < json.length; i++) {
		const char = json[i]!
		if (char === '-' || (char >= '0' && char <= '9')) {
			number.lastIndex = i
			const literal = number.exec(json)![0]
			if (String(Number(literal)) !== literal) return true
			i += literal.length - 1
		} else if (char === '{') open.push(new Set())
		else if (char === '[') open.push(undefined)
		else if (char === '}' || char === ']') open.pop()
		else if (char === '"') {
			let end = i + 1
			while (json[end] !== '"') end += json[end] === '\\' ? 2 : 1
			colon.lastIndex = end + 1
			const keys = open.at(-1)
			if (keys && colon.test(json)) {
				const key: string = JSON.parse(json.slice(i, end + 1))
				if (keys.has(key)) return true
				keys.add(key)
			}
			i = end
		}
	}
	return false
}
/**
 * The same token, or a JWT whose payload is equal once `iat`, `exp`, `nbf`, `jti`, `at_hash`,
 * `c_hash` and `nonce` are removed, is the same viewer. Any other claim change (organisation, role, session) or an
 * unreadable token counts as a new viewer. The server still verifies the token before any
 * write is sent under it.
 */
function sameViewerToken(previous: unknown, next: unknown): boolean {
	if (typeof previous !== 'string' || typeof next !== 'string' || !previous) return false
	if (previous === next) return true
	const claims = viewerClaims(previous)
	return claims !== undefined && claims === viewerClaims(next)
}
