import { SyncError } from './errors'
import { normalizeError } from '../normalize-error'
import {
	captureAdmission,
	checkAdmission,
	forwardedAdmissions,
	type AdmissionRequest,
} from './admission'
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Host detection and opaque SDK callbacks cross this boundary; the engine validates callback values before publication. */
import { createCollection, type CollectionConfig } from '@tanstack/db'
import { getFunctionName, type FunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { convexToJson, jsonToConvex, type Value } from 'convex/values'
import {
	freshClient,
	LocalClientError,
	stateError,
	clientBoundary,
	recheckClient,
	restartClientQueries,
	refusalRecovery,
	checkedPublication,
	publicationCheck,
	warnUnconfirmedScope,
	canAdmit,
	canPublish,
	canAcknowledge,
	queryEvidence,
	deniedQueryReceipt,
	denyQueryReceipt,
	denyClientQueryReceipts,
} from './client'
import { cursorPages } from './pages'
import { platformOnline, subscribePlatformOnline } from './connectivity'
import { queryRows } from './query-result'
import { refusalIdentity, queryRefusal, restoredRefusalError } from './refusal'
import { rejectedDeliveryReply, type DeliveryReply } from './receipt'
import type { KitWriteState } from './delivery'
import { mutationArgs } from './mutation-args'
import { writeSnapshotKey as writeKey } from './write-snapshot'
import { ScopeRetiredError, scopePublicationCheck } from './opened-scopes'
import { validInvalidation } from './channel'
import type {
	KitOptions,
	KitCollection,
	KitCollectionOptions,
	KitUtils,
	KitState,
	createKit as engineCreateKit,
} from './collection'

type Kit = ReturnType<typeof engineCreateKit>
type Query = FunctionReference<'query'>
type Mutation = FunctionReference<'mutation'>
type Declaration = Omit<
	KitCollectionOptions<Query, Record<string, Mutation>, Record<string, Query>>,
	keyof KitOptions
>
type Shell = KitCollection<object>
type SyncStart = CollectionConfig<object, string | number, never, KitUtils>['sync']['sync']
type Producer = ReturnType<SyncStart>
const emptyWrites: KitWriteState = {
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
/** Return native TanStack collections immediately; attach the synchronization engine on use. */
export function createKit(input: KitOptions): Kit {
	return lazyKit(input, false)
}
export function kitCollection<
	Q extends Query,
	M extends Record<string, Mutation> = {},
	P extends Record<string, Query> = {},
>(
	options: KitCollectionOptions<Q, M, P>,
): ReturnType<typeof import('./collection').kitCollection<Q, M, P>> {
	const kit = lazyKit(options, true)
	const collection = kit.collection(options)
	return collection
}
let paginationId = 0
function observe(action: () => void) {
	try {
		action()
	} catch {
		/* An observer cannot interrupt lifecycle fencing. */
	}
}
function lazyKit(input: KitOptions, standalone: boolean): Kit {
	clientBoundary(input.client, input.auth)
	let requested = input.scope
	let hadScope = requested !== null
	let initialScope = requested !== null && freshClient(input.client) ? requested : null
	let generation = 0
	let closed = false
	let closing: Promise<void> | undefined
	const earlyReleaseErrors: Error[] = []
	let engine: Kit | undefined
	let module: typeof import('./collection') | undefined
	let loading: Promise<Kit> | undefined
	let failure: unknown
	let scopeOperation: { epoch: number; promise: Promise<void> } | undefined
	let earlyEpoch:
		| {
				scope: string
				promise: Promise<number>
				refusals: Set<string>
				refusalsLoaded: boolean
				bound?: number
				error?: ScopeRetiredError
				check(): Promise<void> | undefined
				stop(): void
		  }
		| undefined
	const bindInitialEpoch = () => {
		if (engine || earlyEpoch || requested === null) return
		const scope = requested,
			epoch = generation
		const readEpoch = (adapter: Awaited<KitOptions['adapter']>) =>
			adapter?.scopeEpoch?.(scope) ?? adapter?.scopeRegistry?.epoch(scope) ?? Promise.resolve(0)
		const promise =
			input.adapter && 'then' in input.adapter
				? Promise.resolve(input.adapter).then(readEpoch)
				: readEpoch(input.adapter)
		const retire = (cause: ScopeRetiredError) => {
			if (closed || epoch !== generation || !earlyEpoch) return
			earlyEpoch.error = cause
			initialScope = null
			for (const binding of bindings.values()) binding.retire(cause)
		}
		const authority = scopePublicationCheck(promise)
		const check = () =>
			authority()?.catch((cause) => {
				// A fresh preview may discover an already-retired lifetime. Keep its
				// auth observers so confirmed preparation can activate a new one.
				if (cause instanceof ScopeRetiredError && initialScope === scope && !earlyEpoch?.error)
					return
				if (cause instanceof ScopeRetiredError) retire(cause)
				throw cause
			})

		let noticed: { epoch: number; replaced: boolean } | undefined
		const subscribe = (adapter: Awaited<KitOptions['adapter']>) => {
			const receive: Parameters<NonNullable<KitOptions['channel']>['subscribe']>[0] = (message) => {
				if (!validInvalidation(message, scope) || message.kind !== 'retire') return
				if (!noticed || message.epoch > noticed.epoch)
					noticed = { epoch: message.epoch, replaced: message.storageReplaced === true }
				if (earlyEpoch?.bound !== undefined && message.epoch > earlyEpoch.bound)
					retire(new ScopeRetiredError(message.storageReplaced === true))
			}
			const primary = (input.channel ?? adapter?.channel)?.subscribe(receive)
			let retirement: (() => void) | undefined
			try {
				retirement =
					input.channel && input.channel !== adapter?.channel
						? adapter?.channel?.subscribe(receive)
						: undefined
			} catch (cause) {
				try {
					primary?.()
				} catch (cleanup) {
					throw normalizeError(
						new AggregateError([cause, cleanup], 'Channel attachment and rollback failed', { cause }),
						'CHANNEL_SUBSCRIBE_FAILED',
					)
				}
				throw normalizeError(cause, 'CHANNEL_SUBSCRIBE_FAILED')
			}
			return () => {
				for (const release of [primary, retirement]) {
					try {
						release?.()
					} catch (cause) {
						const error = normalizeError(cause, 'CHANNEL_UNSUBSCRIBE_FAILED')
						earlyReleaseErrors.push(error)
						reportScopeError(error)
					}
				}
			}
		}
		let stop = () => {}
		let stopped = false
		earlyEpoch = {
			scope,
			promise,
			refusals: new Set(),
			refusalsLoaded: !('close' in input.client),
			check,
			stop() {
				if (stopped) return
				stopped = true
				stop()
			},
		}
		if (input.adapter && 'then' in input.adapter) {
			void Promise.resolve(input.adapter).then(
				(adapter) => {
					if (stopped) return
					try {
						stop = subscribe(adapter)
					} catch (cause) {
						if (!closed && epoch === generation)
							failed(normalizeError(cause, 'CHANNEL_SUBSCRIBE_FAILED'))
					}
				},
				// Adapter opening failures remain owned by the engine's preparation.
				() => {},
			)
		} else stop = subscribe(input.adapter)
		if ('close' in input.client)
			void Promise.resolve(input.adapter)
				.then((adapter) => adapter?.pending(scope) ?? [])
				.then((markers) => {
					if (closed || epoch !== generation || !earlyEpoch) return
					for (const key of markers) if (key !== null) earlyEpoch.refusals.add(key)
					earlyEpoch.refusalsLoaded = true
					for (const binding of bindings.values()) binding.restoreRefusal()
					recheckClient(clientBoundary(input.client, input.auth))
				})
				.catch((cause) => {
					// The epoch check owns an already-retired preview; confirmed
					// preparation can still activate a fresh lifetime for this scope.
					if (cause instanceof ScopeRetiredError && initialScope === scope && !earlyEpoch?.error)
						return
					if (!closed && epoch === generation)
						failed(normalizeError(cause, 'PERSISTENCE_FAILED'))
				})
		void check()?.catch(() => {})
		void promise
			.then((bound) => {
				if (closed || epoch !== generation || !earlyEpoch) return
				earlyEpoch.bound = bound
				if (noticed && noticed.epoch > bound) retire(new ScopeRetiredError(noticed.replaced))
				else if (!earlyEpoch.error) recheckClient(clientBoundary(input.client, input.auth))
			})
			.catch(() => {})
		void promise.catch((cause) => {
			if (cause instanceof ScopeRetiredError && initialScope !== scope) retire(cause)
		})
	}
	let invokingPreparation = false
	let preparation:
		| {
				scope: string
				epoch: number
				confirmed: boolean
				promise: Promise<void>
				consumed: boolean
		  }
		| undefined
	const beforeScope = input.beforeScope
	const invokePreparation = (scope: string, state: { confirmed: boolean }) => {
		invokingPreparation = true
		try {
			return beforeScope?.(scope, state)
		} finally {
			invokingPreparation = false
		}
	}
	const engineInput = {
		...input,
		beforeScope: beforeScope
			? (scope: string, state: { confirmed: boolean }) => {
					if (
						preparation &&
						!preparation.consumed &&
						preparation.scope === scope &&
						preparation.epoch === generation &&
						preparation.confirmed === state.confirmed
					) {
						preparation.consumed = true
						return preparation.promise
					}
					return invokePreparation(scope, state)
				}
			: undefined,
	}
	const prepareInitial = () => {
		if (engine || preparation || !beforeScope || requested === null) return
		const scope = requested,
			epoch = generation
		const confirmed = canAdmit(clientBoundary(input.client, input.auth))
		const promise = Promise.resolve().then(() => {
			if (!closed && epoch === generation) return invokePreparation(scope, { confirmed })
		})
		preparation = { scope, epoch, confirmed, promise, consumed: false }
		void promise.catch(() => {})
	}
	const reentrant = () => new LocalClientError('beforeScope must not call kit lifecycle methods')
	const listeners = new Set<(cause: Error) => void>()
	const bindings = new Map<string, ReturnType<typeof shell>>()
	if (input.adapter instanceof Promise) void input.adapter.catch(() => {})
	const unavailable = () =>
		new LocalClientError('The kit is closed or switching scope', 'KIT_SCOPE_UNAVAILABLE')
	function failed(cause: unknown) {
		initialScope = null
		for (const binding of bindings.values()) observe(() => binding.fail(cause))
		reportScopeError(cause)
	}
	function reportScopeError(cause: unknown) {
		failure = cause
		const error = cause instanceof Error ? cause : new SyncError(String(cause))
		for (const listener of listeners) observe(() => listener(error))
	}
	function load(): Promise<Kit> {
		if (closed) return Promise.reject(unavailable())
		if (!loading) {
			loading = import('./collection').then((loaded) => {
				module = loaded
				if (closed) throw unavailable()
				engine = loaded.createKit(
					{ ...engineInput, scope: requested },
					{
						get initialScope() {
							return initialScope
						},
						hadScope,
						get scopeEpoch() {
							if (
								(standalone && !input.beforeScope) ||
								!earlyEpoch ||
								earlyEpoch.scope !== requested
							)
								return undefined
							const captured = earlyEpoch
							const promise = captured.promise.then((epoch) => {
								if (captured.error) throw captured.error
								return epoch
							})
							void promise.catch(() => {})
							return { scope: captured.scope, promise, check: captured.check }
						},
						seed: (id) => bindings.get(id)?.collection,
						subscriptions: (id) => bindings.get(id)?.subscriptions,
						paginationId: (id) => bindings.get(id)?.pageId,
						display: (id) => bindings.get(id)?.display(),
					},
				)
				engine.subscribeScopeErrors((cause) => {
					for (const listener of listeners) observe(() => listener(cause))
				})
				for (const binding of bindings.values()) binding.hydrate(engine)
				earlyEpoch?.stop()
				return engine
			})
			void loading.catch((cause) => {
				if (!closed) failed(cause)
			})
		}
		return loading
	}
	function shell(declaration: Declaration) {
		const declaredArgs =
			typeof declaration.args === 'function' ? declaration.args() : (declaration.args ?? {})
		const initialArgs = snapshotArgs(declaredArgs)
		let attached = false
		const engineDeclaration = {
			...declaration,
			args: () =>
				attached
					? typeof declaration.args === 'function'
						? declaration.args()
						: (declaration.args ?? {})
					: initialArgs,
		}
		let target: Shell | undefined
		let targetUtils: KitUtils | undefined
		let mutations: Record<string, (...args: never[]) => DeliveryReply<unknown>> = {}
		let queries: Record<string, (...args: never[]) => Promise<Value>> = {}
		let more: (() => Promise<void>) | undefined
		let released = false
		let retired = false
		let displayKeys = new Set<string | number>()
		let liveObserved = false
		let displayRefused = false
		let displayGeneration = generation
		let displayScope = requested
		let stopDisplay: (() => void) | undefined
		let stopDisplayChannel: (() => void) | undefined
		let displayPages: ReturnType<typeof cursorPages<object>> | undefined
		let state: KitState = { status: 'loading', hasMore: false }
		const stateListeners = new Set<() => void>()
		const writeListeners = new Set<() => void>()
		const fallbackWriteStops = new Set<() => void>()
		const stopFallbackWrites = () => {
			for (const stop of fallbackWriteStops) stop()
		}
		let start:
			| { params: Parameters<SyncStart>[0]; active: boolean; producer?: Producer }
			| undefined
		const notify = () => {
			for (const listener of stateListeners) observe(listener)
		}
		const pageId = declaration.pageSize === undefined ? undefined : --paginationId
		const subscriptions = subscriptionBridge(
			input.client,
			'close' in input.client,
			input.auth,
			() => (target ? undefined : earlyEpoch?.check()),
			(identity) =>
				earlyEpoch?.scope === requested && earlyEpoch.refusalsLoaded
					? earlyEpoch.refusals.has(identity)
					: undefined,
		)
		const keyOf =
			declaration.getKey ??
			((row: Parameters<NonNullable<Declaration['getKey']>>[0]) => {
				if ('_id' in row && (typeof row._id === 'string' || typeof row._id === 'number'))
					return row._id
				throw new SyncError('kitCollection requires getKey for rows without _id')
			})
		const displayReceipts = new Map<
			string,
			{ args: DefaultFunctionArgs; evidence: object | undefined }
		>()
		const displayIdentity = () =>
			requested === null
				? undefined
				: refusalIdentity(requested, getFunctionName(declaration.query), initialArgs)
		let displayRecovery: { identity: string; guard: ReturnType<typeof refusalRecovery> } | undefined
		const recoveryFor = (identity: string) => {
			if (displayRecovery?.identity !== identity) {
				displayRecovery?.guard.release()
				displayRecovery = {
					identity,
					guard: refusalRecovery(clientBoundary(input.client, input.auth), identity, () => {
						if (target || !displayRefused || !displayEligible()) return
						if (recoveryFor(identity).request())
							restartClientQueries(clientBoundary(input.client, input.auth))
					}),
				}
			}
			return displayRecovery.guard
		}
		const captureDisplayReceipt = (args: DefaultFunctionArgs) => {
			const client = clientBoundary(input.client, input.auth)
			// SAFETY: native query arguments are Convex records validated by the serializer.
			displayReceipts.set(JSON.stringify(convexToJson(args as Value)), {
				args,
				evidence: queryEvidence(client, declaration.query, args),
			})
		}
		const displayResultEligible = (args: DefaultFunctionArgs) => {
			const identity = displayIdentity()
			if (!identity || !earlyEpoch?.refusals?.has(identity)) return true
			// SAFETY: native query arguments are Convex records validated by the serializer.
			const receipt = displayReceipts.get(JSON.stringify(convexToJson(args as Value)))
			return (
				!!receipt &&
				deniedQueryReceipt(clientBoundary(input.client, input.auth), identity, args)?.evidence !==
					queryEvidence(clientBoundary(input.client, input.auth), declaration.query, args) &&
				receipt.evidence !==
					queryEvidence(clientBoundary(input.client, input.auth), declaration.query, args)
			)
		}
		const denyDisplayReceipts = () => {
			const identity = displayIdentity()
			if (!identity) return
			displayRefused = true
			recoveryFor(identity).refuse()
			denyClientQueryReceipts(clientBoundary(input.client, input.auth), identity)
			earlyEpoch?.refusals?.add(identity)
			displayPages?.invalidate()
			for (const receipt of displayReceipts.values()) {
				denyQueryReceipt(
					clientBoundary(input.client, input.auth),
					identity,
					declaration.query,
					receipt.args,
				)
				receipt.evidence = queryEvidence(
					clientBoundary(input.client, input.auth),
					declaration.query,
					receipt.args,
				)
			}
		}
		const displayEligible = () =>
			!target &&
			!released &&
			!closed &&
			!retired &&
			start?.active &&
			displayGeneration === generation &&
			displayScope === requested &&
			!(requested === null && hadScope) &&
			(requested === null || (earlyEpoch?.scope === requested && earlyEpoch.bound !== undefined)) &&
			!earlyEpoch?.error &&
			(requested === null || earlyEpoch?.refusalsLoaded === true) &&
			canPublish(clientBoundary(input.client, input.auth))
		const clearDisplay = () => {
			if (start?.active && displayKeys.size) {
				start.params.begin()
				start.params.truncate({ markReady: false })
				start.params.commit()
			}
			displayKeys = new Set()
			liveObserved = false
		}
		const publishDisplay = (rows: object[], more = false) => {
			if (!displayEligible() || !canAcknowledge(clientBoundary(input.client, input.auth))) return
			const keys = new Set<string | number>()
			for (const row of rows) {
				const key = keyOf(row)
				if (keys.has(key)) throw new SyncError('Duplicate collection row key')
				keys.add(key)
			}
			liveObserved = true
			const params = start!.params
			params.begin()
			for (const key of displayKeys) if (!keys.has(key)) params.write({ type: 'delete', key })
			for (const row of rows)
				params.write({ type: displayKeys.has(keyOf(row)) ? 'update' : 'insert', value: row })
			displayKeys = keys
			params.commit()
			displayRefused = false
			const identity = displayIdentity()
			if (identity) recoveryFor(identity).accept()
			state = { status: 'live', hasMore: more }
			params.markReady()
			notify()
		}
		const failDisplay = (cause: unknown) => {
			if (!displayEligible()) return
			if (input.isRefusal?.(cause) ?? queryRefusal(cause)) {
				denyDisplayReceipts()
				clearDisplay()
				const identity = displayIdentity()
				if (identity) recoveryFor(identity).failed(cause)
			}
			state = { status: 'error', error: stateError(cause), hasMore: false }
			notify()
		}
		const prime = () => {
			prepareInitial()
			bindInitialEpoch()
			if (target || released || closed) return
			const epoch = generation
			const subscribe = () => {
				if (target || released || closed || epoch !== generation) return
				const args = initialArgs
				const scopedArgs =
					pageId === undefined
						? args
						: {
								...args,
								paginationOpts: { cursor: null, numItems: declaration.pageSize!, id: pageId },
							}
				captureDisplayReceipt(scopedArgs)
				subscriptions.prime(declaration.query, scopedArgs)
				if ('close' in input.client && !stopDisplay) {
					displayGeneration = generation
					displayScope = requested
					if (pageId === undefined) {
						stopDisplay = subscriptions.subscribe(
							declaration.query,
							scopedArgs,
							(value) => {
								if (!displayEligible() || !displayResultEligible(scopedArgs)) return
								try {
									publishDisplay(queryRows(value))
								} catch (cause) {
									failDisplay(cause)
								}
							},
							failDisplay,
						)
					} else {
						displayPages = cursorPages<object>({
							id: pageId,
							size: declaration.pageSize!,
							key: keyOf,
							maxBytes: Math.min(
								input.retention?.maxEntryBytes ?? 1024 * 1024,
								input.retention?.maxBytes ?? 16 * 1024 * 1024,
							),
							subscribe: (args, receive, failed) => {
								const fullArgs = { ...initialArgs, ...args }
								captureDisplayReceipt(fullArgs)
								return subscriptions.subscribe(
									declaration.query,
									{ ...initialArgs, ...args },
									(value) => {
										if (target || (displayEligible() && displayResultEligible(fullArgs)))
											receive(value)
									},
									failed,
								)
							},
							publish: (rows, _saved, more) => publishDisplay(rows, more),
							fail: failDisplay,
						})
						displayPages.start()
						stopDisplay = () => displayPages?.stop()
					}
					const adapter = input.adapter && !('then' in input.adapter) ? input.adapter : undefined
					stopDisplayChannel = (input.channel ?? adapter?.channel)?.subscribe((message) => {
						if (target || requested === null || !validInvalidation(message, requested)) return
						if (message.kind === 'queue') return
						if (message.kind === 'recover') {
							if (
								displayRefused &&
								message.identity === displayIdentity() &&
								earlyEpoch?.refusals.has(message.identity) &&
								recoveryFor(message.identity).request()
							)
								restartClientQueries(clientBoundary(input.client, input.auth))
							return
						}
						if (
							message.kind !== 'retire' &&
							(message.identity === null ||
								message.identity ===
									refusalIdentity(requested, getFunctionName(declaration.query), initialArgs))
						) {
							denyDisplayReceipts()
							clearDisplay()
						}
					})
				}
			}
			subscribe()
		}
		const ready = () => {
			const epoch = generation
			if (retired) return Promise.reject(state.error)
			if (released || closed) return Promise.reject(unavailable())
			prepareInitial()
			bindInitialEpoch()
			return load().then(() => {
				if (retired) throw state.error
				if (released || closed || epoch !== generation) throw unavailable()
				if (earlyEpoch?.error) throw earlyEpoch.error
				return target!
			})
		}
		const action = <T>(invoke: (utils: KitUtils) => Promise<T>) => {
			if (retired) return Promise.reject(state.error)
			if (targetUtils && !released && !closed) return invoke(targetUtils)
			return ready().then(() => {
				if (released || closed) throw unavailable()
				return invoke(targetUtils!)
			})
		}
		const release = async (close: boolean) => {
			if (released) return
			cancelAdmissions()
			if (!target && loading) {
				await load()
			}
			if (!target) {
				stopFallbackWrites()
				if (standalone) earlyEpoch?.stop()
				released = true
				if (start) {
					start.active = false
					stopProducer(start.producer)
				}
				bindings.delete(declaration.id)
				subscriptions.close()
				state = { status: 'closed', hasMore: false }
				notify()
				await collection.cleanup({ dependents: true })
				return
			}
			if (close) released = true
			try {
				await (close ? targetUtils!.close() : targetUtils!.release())
			} catch (cause) {
				if (close) released = false
				throw cause
			}
			if (standalone) earlyEpoch?.stop()
			released = true
			subscriptions.close()
			bindings.delete(declaration.id)
		}
		let stateSnapshot = state
		let writeSnapshot = emptyWrites
		let writeSnapshotKey = writeKey(emptyWrites)
		const utils: KitUtils = {
			getState: () => {
				const value = retired ? state : (targetUtils?.getState() ?? state)
				if (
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
				const value = targetUtils?.getWriteState() ?? {
					...emptyWrites,
					online:
						platformOnline() && (input.client.connectionState?.().isWebSocketConnected ?? true),
				}
				const key = writeKey(value)
				if (key !== writeSnapshotKey || !Object.is(writeSnapshot.error, value.error)) {
					writeSnapshot = value
					writeSnapshotKey = key
				}
				return writeSnapshot
			},
			subscribeWrites(listener) {
				writeListeners.add(listener)
				const changed = () => {
					if (!targetUtils) observe(listener)
				}
				const offConnection = input.client.subscribeToConnectionState?.(changed)
				const offPlatform = subscribePlatformOnline(changed)
				let stopped = false
				const stop = () => {
					if (stopped) return
					stopped = true
					fallbackWriteStops.delete(stop)
					offConnection?.()
					offPlatform()
				}
				if (targetUtils || released || closed) stop()
				else fallbackWriteStops.add(stop)
				return () => {
					writeListeners.delete(listener)
					stop()
				}
			},
			awaitSync: () => {
				collection.startSyncImmediate()
				return new Promise<void>((resolve, reject) => {
					const check = () => {
						if (
							!targetUtils &&
							state.status === 'error' &&
							earlyEpoch?.refusals.has(displayIdentity()!)
						) {
							stateListeners.delete(check)
							reject(state.error)
						}
					}
					stateListeners.add(check)
					check()
					void action((utils) => utils.awaitSync()).then(
						() => {
							stateListeners.delete(check)
							resolve()
						},
						(cause) => {
							stateListeners.delete(check)
							reject(cause)
						},
					)
				})
			},
			refresh: () => action((utils) => utils.refresh()),
			retryPersistence: () => action((utils) => utils.retryPersistence()),
			purge: () => action((utils) => utils.purge()),
			close: () => release(true),
			release: () => release(false),
			flushWrites: () => action((utils) => utils.flushWrites()),
			resumeWrites: () => action((utils) => utils.resumeWrites()),
			retryWrite: (id) => action((utils) => utils.retryWrite(id)),
			discardWrite: (id) => action((utils) => utils.discardWrite(id)),
			clearFailed: () => action((utils) => utils.clearFailed()),
			getRowKey: (row) => targetUtils?.getRowKey(row) ?? row._id,
		}
		// SAFETY: the native shell's aliases and loadMore are installed before exposure.
		const collection = createCollection<object, string | number, KitUtils>({
			id: declaration.id,
			getKey:
				declaration.getKey ??
				((row) => {
					if ('_id' in row && (typeof row._id === 'string' || typeof row._id === 'number'))
						return row._id
					throw new SyncError('kitCollection requires getKey for rows without _id')
				}),
			gcTime: declaration.gcTime,
			utils: { ...utils },
			sync: {
				rowUpdateMode: 'full',
				sync(params) {
					if (released || closed) throw new LocalClientError('Collection is closed')
					prime()
					const run: NonNullable<typeof start> = { params, active: true }
					start = run
					void load()
						.then(() => {
							if (run.active && !released && !closed)
								run.producer = collection.config.sync.sync(params)
						})
						.catch((cause) => {
							if (run.active && !released && !closed)
								observe(() =>
									params.fail(cause instanceof Error ? cause : new SyncError(String(cause))),
								)
						})
					return () => {
						run.active = false
						stopProducer(run.producer)
						if (!target) subscriptions.close()
						if (start === run) start = undefined
					}
				},
			},
		}) as Shell
		const cancelledAdmissions = new Set<(cause: unknown) => void>()
		const cancelAdmissions = (cause: unknown = unavailable()) => {
			for (const reject of cancelledAdmissions) reject(cause)
			cancelledAdmissions.clear()
		}
		const mutationAliases = Object.fromEntries(
			Object.keys(declaration.mutations ?? {}).map((alias) => {
				const invoke = (
					inputArgs: DefaultFunctionArgs,
					request?: AdmissionRequest,
					clientKey?: string,
				): DeliveryReply<unknown> => {
					try {
						if (retired) throw state.error
						if (released || closed) throw unavailable()
						if (target) {
							// SAFETY: the alias was declared on this shell and installed by its typed engine target.
							return request
								? forwardedAdmissions.get(mutations[alias])!(inputArgs, request, clientKey)
								: mutations[alias]!(inputArgs as never)
						}
						const scope = requested,
							epoch = generation
						request ??= captureAdmission({
							client: input.client,
							auth: input.auth,
							scope,
							generation: epoch,
							current: () =>
								!closed && !released && !retired && requested === scope && generation === epoch,
							displayPermitted: liveObserved,
							initial: requested === initialScope,
						})
						const captured = snapshotArgs(mutationArgs(inputArgs))
						let resolveStored!: () => void, rejectStored!: (cause: unknown) => void
						const stored = new Promise<void>((resolve, reject) => {
							resolveStored = resolve
							rejectStored = reject
						})
						let cancel!: (cause: unknown) => void
						const cancelled = new Promise<never>((_, reject) => {
							cancel = reject
						})
						cancelledAdmissions.add(cancel)
						const reply = Promise.race([ready(), cancelled])
							.then(() => {
								checkAdmission(request!, 'commit')
								const actual = forwardedAdmissions.get(mutations[alias])!(
									captured,
									request!,
									clientKey,
								)
								void actual.stored.then(resolveStored, rejectStored)
								return actual
							})
							.finally(() => cancelledAdmissions.delete(cancel))
						void reply.catch(rejectStored)
						void stored.catch(() => {})
						return Object.assign(reply, { stored })
					} catch (cause) {
						return rejectedDeliveryReply(cause)
					}
				}
				const call = (args: DefaultFunctionArgs = {}) => invoke(args)
				forwardedAdmissions.set(call, invoke)
				return [alias, call]
			}),
		)
		const queryAliases = Object.fromEntries(
			Object.keys(declaration.queries ?? {}).map((alias) => [
				alias,
				(...args: never[]) =>
					target && !released && !closed && !retired
						? queries[alias]!(...args)
						: ready().then(() => queries[alias]!(...args)),
			]),
		)
		const loadMore = () =>
			target && !released && !closed && !retired ? more!() : ready().then(() => more!())
		const install = () => {
			Object.assign(collection.utils, utils)
			Object.assign(collection, { mutations: mutationAliases, queries: queryAliases, loadMore })
		}
		install()
		return {
			collection,
			declaration,
			signature: signature(declaration),
			subscriptions,
			pageId,
			display() {
				if (displayGeneration !== generation || displayScope !== requested || retired || released)
					return
				return { keys: displayKeys, observed: liveObserved, pages: displayPages }
			},
			restoreRefusal() {
				const identity = displayIdentity()
				if (target || released || retired || !identity || !earlyEpoch?.refusals.has(identity))
					return
				displayRefused = true
				recoveryFor(identity).refuse()
				clearDisplay()
				state = { status: 'error', error: restoredRefusalError(), hasMore: false }
				notify()
			},
			invalidateDisplay() {
				cancelAdmissions(new ScopeRetiredError())
				displayRecovery?.guard.release()
				displayRecovery = undefined
				if (target) return
				subscriptions.hold()
				stopDisplay?.()
				stopDisplay = undefined
				stopDisplayChannel?.()
				stopDisplayChannel = undefined
				displayPages = undefined
				clearDisplay()
			},
			fence() {
				displayRecovery?.guard.release()
				displayRecovery = undefined
				subscriptions.close()
			},
			clearRetirement() {
				retired = false
			},
			retire(cause: ScopeRetiredError) {
				cancelAdmissions(cause)
				retired = true
				clearDisplay()
				stopDisplay?.()
				subscriptions.close()
				state = { status: 'closed', error: stateError(cause), hasMore: false }
				notify()
			},
			fail(cause: unknown) {
				state = { status: 'error', error: stateError(cause), hasMore: false }
				notify()
			},
			async dispose() {
				released = true
				const results = await Promise.allSettled([
					stopFallbackWrites,
					() => displayRecovery?.guard.release(),
					cancelAdmissions,
					() => stopDisplay?.(),
					() => stopDisplayChannel?.(),
					() => subscriptions.close(),
					() => {
						if (start) {
							start.active = false
							stopProducer(start.producer)
						}
					},
					() => {
						state = { status: 'closed', hasMore: false }
						notify()
					},
					() => collection.cleanup({ dependents: true }),
				].map(async (end) => end()))
				for (const result of results)
					if (result.status === 'rejected') {
						const error = normalizeError(result.reason, 'COLLECTION_CLEANUP_FAILED')
						reportScopeError(error)
						throw error
					}
			},
			hydrate(kit: Kit) {
				if (released) return
				subscriptions.hold()
				// SAFETY: both engine paths hydrate this declaration's real shell; only generic row evidence is erased internally.
				target =
					standalone && !input.beforeScope
						? (module!.kitCollection(
								{ ...input, ...engineDeclaration },
								{
									reuse: collection,
									subscriptions,
									initialPageId: pageId,
									initialDisplay:
										displayGeneration === generation && displayScope === requested
											? { keys: displayKeys, observed: liveObserved, pages: displayPages }
											: undefined,
									initialScopeAuthority: earlyEpoch?.check,
									initialScopeEpoch: earlyEpoch?.promise.then((epoch) => {
										if (earlyEpoch?.error) throw earlyEpoch.error
										return epoch
									}),
								},
							) as Shell)
						: (kit.collection(engineDeclaration) as Shell)
				if (target !== collection) throw new SyncError('Collection already belongs to another kit')
				displayRecovery?.guard.release()
				displayRecovery = undefined
				if (!displayPages) stopDisplay?.()
				stopDisplay = undefined
				stopDisplayChannel?.()
				stopDisplayChannel = undefined
				attached = true
				targetUtils = { ...target.utils }
				stopFallbackWrites()
				mutations = target.mutations
				queries = target.queries
				more = target.loadMore
				targetUtils.subscribeState(notify)
				targetUtils.subscribeWrites(() => {
					for (const listener of writeListeners) observe(listener)
				})
				install()
				notify()
			},
		}
	}
	const kit = {
		get initialScope() {
			return engine ? engine.initialScope : requested === initialScope ? initialScope : null
		},
		collection(declaration: Declaration) {
			if (closed) throw unavailable()
			if (requested !== null) warnUnconfirmedScope(input.client)
			if (
				declaration.pageSize !== undefined &&
				(!Number.isSafeInteger(declaration.pageSize) || declaration.pageSize < 1)
			)
				throw new SyncError('pageSize must be a positive safe integer')
			const existing = bindings.get(declaration.id)
			if (existing && engine && !standalone) return engine.collection(declaration)
			if (existing) {
				if (existing.signature !== signature(declaration))
					throw new SyncError(
						`Collection id ${declaration.id} has different query arguments; release it before reuse`,
					)
				return existing.collection
			}
			const binding = shell(declaration)
			bindings.set(declaration.id, binding)
			binding.restoreRefusal()
			if (engine) binding.hydrate(engine)
			if (failure) binding.fail(failure)
			return binding.collection
		},
		setScope(next: string | null) {
			if (invokingPreparation) return Promise.reject(reentrant())
			if (closed) return Promise.reject(unavailable())
			if (scopeOperation?.epoch === generation && next === requested) return scopeOperation.promise
			if (next !== requested) {
				if (!hadScope && next !== null && freshClient(input.client)) initialScope = next
				else initialScope = null
				requested = next
				hadScope ||= next !== null
				++generation
				for (const binding of bindings.values()) binding.invalidateDisplay()
				earlyEpoch?.stop()
				earlyEpoch = undefined
				for (const binding of bindings.values()) binding.clearRetirement()
				// Native rows are never buffered by the bridge; keep the SDK query for authenticated adoption.
				if (!engine && !('close' in input.client))
					for (const binding of bindings.values()) binding.fence()
			}
			if (engine) {
				const operation = engine.setScope(next)
				void operation.then(
					() => {
						if (!closed && next === requested) {
							earlyEpoch = undefined
							for (const binding of bindings.values()) binding.clearRetirement()
						}
					},
					() => {},
				)
				void operation.catch(() => {
					initialScope = null
				})
				return operation
			}
			bindInitialEpoch()
			const epoch = generation
			const operation = load().then((loaded) => {
				if (!closed && epoch === generation) return loaded.setScope(next)
			})
			scopeOperation = { epoch, promise: operation }
			void operation.then(
				() => {
					if (scopeOperation?.promise === operation) scopeOperation = undefined
				},
				() => {
					if (epoch === generation) initialScope = null
					if (scopeOperation?.promise === operation) scopeOperation = undefined
				},
			)
			return operation
		},
		subscribeScopeErrors(listener: (cause: Error) => void) {
			listeners.add(listener)
			if (failure)
				queueMicrotask(() => {
					if (listeners.has(listener))
						observe(() =>
							listener(failure instanceof Error ? failure : new SyncError(String(failure))),
						)
				})
			return () => {
				listeners.delete(listener)
			}
		},
		purge() {
			if (invokingPreparation) return Promise.reject(reentrant())
			initialScope = null
			++generation
			for (const binding of bindings.values()) binding.invalidateDisplay()
			return engine ? engine.purge() : load().then((loaded) => loaded.purge())
		},
		close() {
			if (invokingPreparation) return Promise.reject(reentrant())
			if (closing) return closing
			const completion = Promise.withResolvers<void>()
			closing = completion.promise
			closed = true
			++generation
			void (async () => {
				const errors: unknown[] = []
				try {
					earlyEpoch?.stop()
				} catch (cause) {
					errors.push(normalizeError(cause, 'CHANNEL_UNSUBSCRIBE_FAILED'))
				}
				errors.push(...earlyReleaseErrors)
				const endings = Array.from(bindings.values(), (binding) => binding.dispose())
				endings.push(
					engine ? engine.close() : (loading?.then(() => {}, () => {}) ?? Promise.resolve()),
				)
				const results = await Promise.allSettled(endings)
				for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
				listeners.clear()
				if (errors.length) throw errors[0]
			})().then(completion.resolve, completion.reject)
			return closing
		},
	}
	clientBoundary(input.client, input.auth)
	if (
		typeof window !== 'undefined' ||
		(typeof navigator !== 'undefined' && navigator.product === 'ReactNative')
	) {
		bindInitialEpoch()
		void load().catch(() => {})
	}
	// SAFETY: declarations preserve the engine generic contract and forwarding aliases.
	return kit as Kit
}

/** Retain the initial SDK watch until the engine installs its observer. No rows are published here. */
function subscriptionBridge(
	raw: KitOptions['client'],
	native: boolean,
	auth?: boolean,
	check?: () => Promise<void> | undefined,
	refusalState?: (identity: string) => boolean | undefined,
) {
	let boundary: KitOptions['client'] | undefined
	const client = () => (boundary ??= clientBoundary(raw, auth))
	type Entry = {
		evidence: object | undefined
		ref: Query
		args: DefaultFunctionArgs
		release(): void
		listeners: Set<{ receive(value: unknown): void; fail(cause: unknown): void }>
		buffered?: { value: unknown; error: boolean }
		primed: boolean
	}
	const entries = new Map<string, Entry>()
	let holding = false
	// SAFETY: SDK query arguments are Convex records; the serializer validates their values.
	const key = (ref: Query, args: DefaultFunctionArgs) =>
		getFunctionName(ref) + '\n' + JSON.stringify(convexToJson(args as Value))
	const sweep = () => {
		for (const [id, entry] of entries)
			if (!entry.primed && !entry.listeners.size) {
				entry.release()
				entries.delete(id)
			}
	}
	const acquire = (
		ref: Query,
		args: DefaultFunctionArgs,
		primed: boolean,
		listener?: { receive(value: unknown): void; fail(cause: unknown): void },
	) => {
		const id = key(ref, args)
		let entry = entries.get(id)
		if (entry) {
			if (listener) entry.listeners.add(listener)
			return entry
		}
		entry = {
			release: () => {},
			listeners: new Set(listener ? [listener] : []),
			primed,
			ref,
			args,
			evidence: queryEvidence(client(), ref, args),
		}
		entries.set(id, entry)
		const owned = entry
		const receive = (value: unknown) => {
			if (!native && owned.primed) owned.buffered = { value, error: false }
			for (const listener of owned.listeners) listener.receive(value)
		}
		const fail = (cause: unknown) => {
			if (!native && owned.primed) owned.buffered = { value: cause, error: true }
			for (const listener of owned.listeners) listener.fail(cause)
		}
		checkedPublication(receive, () => {
			const checks = [
				check?.(),
				...[...owned.listeners].map((listener) => publicationCheck(listener.receive)),
			].filter((value) => value !== undefined)
			return checks.length ? Promise.all(checks).then(() => {}) : undefined
		})
		const activeClient = client()
		if ('onUpdate' in activeClient) owned.release = activeClient.onUpdate(ref, args, receive, fail)
		else {
			const watch = activeClient.watchQuery(ref, args)
			const notify = () => {
				try {
					const value = watch.localQueryResult()
					if (value !== undefined) receive(value)
				} catch (cause) {
					fail(cause)
				}
			}
			owned.release = watch.onUpdate(notify)
			notify()
		}
		return owned
	}
	return {
		refusalState: (identity: string) => refusalState?.(identity),
		resetReceipts() {
			for (const entry of entries.values())
				entry.evidence = queryEvidence(client(), entry.ref, entry.args)
		},
		receipt(ref: Query, args: DefaultFunctionArgs): { evidence: object | undefined } | undefined {
			return entries.get(key(ref, args))
		},
		prime(ref: Query, args: DefaultFunctionArgs) {
			acquire(ref, args, true)
		},
		hold() {
			holding = native
		},
		settle() {
			holding = false
			sweep()
		},
		close() {
			for (const entry of entries.values()) entry.release()
			entries.clear()
			holding = false
		},
		subscribe(
			ref: Query,
			args: DefaultFunctionArgs,
			receive: (value: unknown) => void,
			fail: (cause: unknown) => void,
		) {
			const listener = { receive, fail }
			const entry = acquire(ref, args, false, listener)
			entry.primed = false
			if (entry.buffered) {
				const { value, error } = entry.buffered
				entry.buffered = undefined
				queueMicrotask(() => {
					if (entry.listeners.has(listener)) {
						if (error) fail(value)
						else receive(value)
					}
				})
			} else recheckClient(client())
			return () => {
				entry.listeners.delete(listener)
				if (!holding) sweep()
			}
		},
	}
}

function stopProducer(producer: Producer) {
	if (typeof producer === 'function') producer()
	else producer?.cleanup?.()
}

function signature(input: Declaration) {
	// SAFETY: declaration arguments are Convex records; the serializer validates their values.
	return JSON.stringify([
		getFunctionName(input.query),
		input.pageSize,
		JSON.stringify(
			convexToJson((typeof input.args === 'function' ? input.args() : (input.args ?? {})) as Value),
		),
		Object.entries(input.mutations ?? {})
			.map(([alias, raw]) => [alias, getFunctionName('mutation' in raw ? raw.mutation : raw)])
			.sort(),
		Object.entries(input.queries ?? {})
			.map(([alias, ref]) => [alias, getFunctionName(ref)])
			.sort(),
	])
}

function snapshotArgs(input: DefaultFunctionArgs): DefaultFunctionArgs {
	// SAFETY: Convex's serializer validates the argument record; decoding preserves that record shape.
	return jsonToConvex(
		JSON.parse(JSON.stringify(convexToJson(input as Value))),
	) as DefaultFunctionArgs
}
