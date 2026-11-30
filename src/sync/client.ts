/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- The client boundary preserves SDK lifecycle provenance independently of server error text. */
import type { KitClient } from './collection'
import { getFunctionName, type FunctionReference, type DefaultFunctionArgs } from 'convex/server'
import { convexToJson, type Value } from 'convex/values'

/** Created only at the local SDK boundary, never inferred from a server's message. */
export class LocalClientError extends Error {}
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
const boundaries = new WeakMap<KitClient, KitClient>()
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
type NativeSync = {
	hasSyncedPastLastReconnect(): boolean
	getMaxObservedTimestamp(): { toString(): string } | undefined
	addOnTransitionHandler(listener: () => void): () => void
}
/** Observe close before the SDK can abandon outstanding query promises. */
export function clientBoundary(client: KitClient): KitClient {
	const previous = boundaries.get(client)
	if (previous) return previous
	const listeners = new Set<() => void>()
	const deliveries = new Set<() => void>()
	let closed = 'closed' in client && client.closed === true
	let generation = 0
	const connectionState = () => {
		if (closed) return undefined
		try {
			return client.connectionState?.()
		} catch {
			closed = true
			return undefined
		}
	}
	const sync = nativeSync(client)
	const stamp = () => sync?.getMaxObservedTimestamp()?.toString()
	let transitionStamp = stamp()
	const rechecks = new Set<() => void>()
	let notifyingSafe = true
	let connection = connectionState()
	let connected = connection?.isWebSocketConnected ?? !closed
	const observations = new Map<
		string,
		{ value: Value | Error; generation: number; safe: boolean }
	>()
	const owners = new Map<string, number>()
	const checkConnection = () => {
		const state = connectionState()
		const next = state?.isWebSocketConnected ?? !closed
		if (
			next !== connected ||
			state?.connectionCount !== connection?.connectionCount ||
			state?.connectionRetries !== connection?.connectionRetries
		)
			generation++
		connected = next
		connection = state
	}
	const releaseConnection = closed
		? undefined
		: client.subscribeToConnectionState?.(() => {
				checkConnection()
				for (const recheck of rechecks) recheck()
			})
	const releaseTransitions = sync?.addOnTransitionHandler(() => {
		transitionStamp = stamp()
		checkConnection()
		for (const recheck of rechecks) recheck()
	})
	const keyOf = (ref: Parameters<typeof getFunctionName>[0], args: DefaultFunctionArgs) =>
		// SAFETY: Convex query arguments are a record of native Convex values.
		JSON.stringify([getFunctionName(ref), convexToJson(args as Record<string, Value>)])
	const closedError = () => new LocalClientError('The Convex client is closed')
	const hasClose = 'close' in client && typeof client.close === 'function'
	if ('close' in client && typeof client.close === 'function') {
		const close = client.close
		client.close = function (this: unknown, ...args: unknown[]) {
			// Preserve server outcomes received before close while validating after any
			// synchronous app callback has registered its native mutation.
			for (const deliver of sync && stamp() !== transitionStamp ? [] : [...deliveries]) {
				try {
					deliver()
				} catch {
					/* Observers cannot prevent the app's SDK close. */
				}
			}
			closed = true
			for (const listener of [releaseConnection, releaseTransitions, ...listeners]) {
				try {
					listener?.()
				} catch {
					/* A consumer callback cannot prevent SDK close. */
				}
			}
			return close.apply(this, args)
		}
	}
	const boundary: KitClient = {
		onUpdate(ref, args, receive, fail) {
			if (closed) {
				queueMicrotask(() => fail?.(closedError()))
				return subscription(() => {})
			}
			const key = keyOf(ref, args)
			owners.set(key, (owners.get(key) ?? 0) + 1)
			const forget = () => {
				const count = owners.get(key)! - 1
				if (count) owners.set(key, count)
				else {
					owners.delete(key)
					observations.delete(key)
				}
			}
			let baseline: unknown,
				baselineKnown = false
			let lastGeneration = generation,
				wasInflight = mutationsInFlight(client)
			let current: (() => Value | undefined) | undefined
			let sequence = 0
			const pending = new Set<() => void>()
			const observe = (value: Value | Error, failed = false, resynced = false) => {
				const revision = ++sequence
				checkConnection()
				const nextStamp = stamp()
				const safe =
					!mutationsInFlight(client) &&
					(!sync ||
						nextStamp !== transitionStamp ||
						resynced ||
						(baselineKnown && sameOutcome(value, baseline) && sync.hasSyncedPastLastReconnect()))
				// A new listener's initial cache replay is not a new server outcome.
				if (
					!baselineKnown ||
					!sameOutcome(value, baseline) ||
					resynced ||
					(lastGeneration !== generation && sync?.hasSyncedPastLastReconnect())
				) {
					observations.set(key, { value, generation: connected ? generation : -1, safe })
					baseline = value
					baselineKnown = true
				}
				lastGeneration = generation
				const deliver = () => {
					if (sync && !failed && !pending.delete(deliver)) return
					deliveries.delete(deliver)
					if (closed || revision !== sequence) return
					if (sync && !failed) {
						try {
							if (!sameOutcome(value, current?.())) return
						} catch {
							return
						}
					}
					const accepted = safe && !mutationsInFlight(client)
					const observed = observations.get(key)
					if (observed && sameOutcome(observed.value, value)) observed.safe = accepted
					const previousSafe = notifyingSafe
					notifyingSafe = accepted
					try {
						if (failed) fail?.(value instanceof Error ? value : new Error(String(value)))
						else receive(value)
					} finally {
						notifyingSafe = previousSafe
					}
				}
				if (sync && !failed) {
					pending.add(deliver)
					deliveries.add(deliver)
					queueMicrotask(deliver)
				} else deliver()
			}
			const recheck = () => {
				const inflight = mutationsInFlight(client)
				const idle = wasInflight && !inflight
				wasInflight = inflight
				if (closed || !current || !connected || (sync && !sync.hasSyncedPastLastReconnect())) return
				if (lastGeneration === generation && !idle) return
				try {
					const value = current()
					if (value !== undefined) observe(value, false, true)
				} catch (error) {
					observe(error instanceof Error ? error : new Error(String(error)), true, true)
				}
			}
			rechecks.add(recheck)
			const onClose = () => fail?.(closedError())
			listeners.add(onClose)
			try {
				let release: () => void
				if ('onUpdate' in client) {
					const watch = client.onUpdate(
						ref,
						args,
						(value) => observe(value),
						(error) => observe(error instanceof Error ? error : new Error(String(error)), true),
					)
					release = watch
					current = () => watch.getCurrentValue()
					try {
						baseline = watch.getCurrentValue()
						baselineKnown = baseline !== undefined
					} catch (error) {
						baseline = error
						baselineKnown = true
					}
				} else {
					const watch = client.watchQuery(ref, args)
					current = () => watch.localQueryResult()
					try {
						baseline = watch.localQueryResult()
						baselineKnown = baseline !== undefined
					} catch (error) {
						baseline = error
						baselineKnown = true
					}
					const notify = () => {
						if (closed) return
						try {
							const result = watch.localQueryResult()
							if (result !== undefined) observe(result)
						} catch (error) {
							observe(error instanceof Error ? error : new Error(String(error)), true)
						}
					}
					release = watch.onUpdate(notify)
					notify()
				}
				return subscription(() => {
					for (const deliver of pending) deliveries.delete(deliver)
					pending.clear()
					listeners.delete(onClose)
					rechecks.delete(recheck)
					forget()
					release()
				})
			} catch (error) {
				listeners.delete(onClose)
				rechecks.delete(recheck)
				forget()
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
					reject(new LocalClientError('The query owner is closed'))
					return
				}
				let release: (() => void) | undefined,
					settled = false
				const finish = (complete: () => void) => {
					if (settled) return
					settled = true
					listeners.delete(onClose)
					signal?.removeEventListener('abort', onClose)
					try {
						complete()
					} finally {
						release?.()
					}
				}
				const fail = (error: unknown) => finish(() => reject(error))
				const onClose = () =>
					fail(new LocalClientError('The query owner or Convex client is closed'))
				listeners.add(onClose)
				signal?.addEventListener('abort', onClose, { once: true })
				if (!hasClose) {
					// Custom transports retain their explicit one-shot semantics.
					try {
						client.query!(ref, args).then((value) => finish(() => resolve(value)), fail)
					} catch (error) {
						fail(error)
					}
					return
				}
				checkConnection()
				const key = keyOf(ref, args)
				const eligible = () => {
					checkConnection()
					const observed = observations.get(key)
					return (
						connected &&
						!mutationsInFlight(client) &&
						(!sync || (observed?.safe && observed.generation === generation))
					)
				}
				try {
					const receive = (value: Value) => {
						if (eligible()) finish(() => resolve(value))
					}
					const refusal = (error: Error) => {
						if (error instanceof LocalClientError || eligible()) fail(error)
					}
					release =
						'onUpdate' in boundary ? boundary.onUpdate(ref, args, receive, refusal) : undefined
					if (settled) release?.()
				} catch (error) {
					fail(error)
				}
			})
		// SAFETY: native SDK query refs determine the result type; this boundary forwards values unchanged.
		boundary.query = read as NonNullable<KitClient['query']>
		reads.set(client, read)
		reads.set(boundary, read)
	}

	if (client.mutation) boundary.mutation = client.mutation.bind(client)
	acknowledgements.set(client, () => notifyingSafe && !mutationsInFlight(client))
	acknowledgements.set(boundary, () => notifyingSafe && !mutationsInFlight(client))
	if (client.subscribeToConnectionState)
		boundary.subscribeToConnectionState = (listener) =>
			closed ? () => {} : client.subscribeToConnectionState!(listener)
	boundaries.set(client, boundary)
	boundaries.set(boundary, boundary)
	return boundary
}

/** Installed SDK internals expose resync completion, including unchanged queries. */
function nativeSync(client: KitClient): NativeSync | undefined {
	try {
		const sync = 'sync' in client ? client.sync : 'client' in client ? client.client : undefined
		if (
			sync &&
			typeof sync === 'object' &&
			'hasSyncedPastLastReconnect' in sync &&
			typeof sync.hasSyncedPastLastReconnect === 'function' &&
			'getMaxObservedTimestamp' in sync &&
			'addOnTransitionHandler' in sync
		)
			// SAFETY: the installed SDK exposes these runtime methods on BaseConvexClient.
			return sync as NativeSync
	} catch {
		// A closed SDK cannot expose its sync client. Local close handling remains authoritative.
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

/** SDK getters reconstruct cached errors; object identity cannot identify their replay. */
function sameOutcome(value: Value | Error, baseline: unknown) {
	if (Object.is(value, baseline)) return true
	if (
		!(value instanceof Error) ||
		!(baseline instanceof Error) ||
		value.message !== baseline.message
	)
		return false
	if (!('data' in value) || !('data' in baseline))
		return !('data' in value) && !('data' in baseline)
	try {
		// SAFETY: native ConvexError data uses Convex values, including bigint and bytes.
		return (
			JSON.stringify(convexToJson(value.data as Value)) ===
			JSON.stringify(convexToJson(baseline.data as Value))
		)
	} catch {
		// Custom error data can be outside Convex's value domain. Never throw from a callback.
		return Object.is(value.data, baseline.data)
	}
}
