import { SyncError } from './errors'
/* oxlint-disable anti-slop/no-unknown-type-aliases, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof -- Fixture results cross the same opaque function-reference boundary as a Convex client. */
import type { ConvexClient } from 'convex/browser'
import {
	getFunctionName,
	type DefaultFunctionArgs,
	type FunctionArgs,
	type FunctionReference,
	type FunctionReturnType,
} from 'convex/server'
import { createKit, memoryAdapter } from './collection'

type Query = FunctionReference<'query'>
type Mutation = FunctionReference<'mutation'>
type ClientQuery = Parameters<ConvexClient['query']>[0]
type Fixture<F extends FunctionReference<'query' | 'mutation'>> =
	| FunctionReturnType<F>
	| ((args: FunctionArgs<F>) => FunctionReturnType<F> | Promise<FunctionReturnType<F>>)
type Resolver = (args: DefaultFunctionArgs) => unknown
const loading = Symbol('cvx-kit/testing.loading')
class QueryError {
	constructor(private readonly error: Error) {}
	get cause() {
		return this.error
	}
}
type QueryFixture<F extends Query> = Fixture<F> | typeof loading | QueryError

/** A real kit backed by isolated memory storage and typed, network-free function fixtures. */
export function testKit<
	Q extends Record<string, Query>,
	M extends Record<string, Mutation> = {},
>(options: {
	queries: Q
	results: { [K in keyof Q]: QueryFixture<Q[K]> }
	mutations?: M
	handlers?: { [K in keyof M]?: Fixture<M[K]> }
	scope?: string | null
	/** Require authenticated native fixture evidence; defaults to anonymous fixture mode. */
	auth?: boolean
	/** Start a fresh offline preview; confirm() supplies the fixture's server evidence. */
	confirmed?: boolean
}) {
	const queries = new Map<string, Resolver>()
	const mutations = new Map<string, Resolver>()
	const calls = new Map<string, DefaultFunctionArgs[]>()
	const watches = new Map<string, Set<() => Promise<void>>>()
	const pendingReads = new Set<() => void>()
	const adapter = memoryAdapter()
	let closed = false
	let confirmed = options.confirmed ?? true
	const connections = new Set<() => void>()
	const queryIds = new Map<string, number>()
	const remoteResults = new Map<number, unknown>()
	const queryId = (name: string, args: DefaultFunctionArgs) => {
		const key = JSON.stringify([name, args])
		if (!queryIds.has(key)) queryIds.set(key, queryIds.size)
		return queryIds.get(key)!
	}
	for (const alias of Object.keys(options.queries))
		queries.set(getFunctionName(options.queries[alias]), resolver(options.results[alias]))
	for (const alias of Object.keys(options.mutations ?? {})) {
		const fixture = options.handlers?.[alias]
		if (fixture !== undefined)
			mutations.set(getFunctionName(options.mutations![alias]), resolver(fixture))
	}
	async function read<F extends ClientQuery>(
		ref: F,
		args: FunctionArgs<F>,
	): Promise<FunctionReturnType<F> | typeof loading> {
		if (closed) throw new SyncError('Test kit is closed')
		const name = getFunctionName(ref)
		const fixture = queries.get(name)
		if (!fixture) throw new SyncError(`No query fixture for ${name}`)
		const result = await fixture(structuredClone(args))
		if (result === loading) return loading
		if (result instanceof QueryError) throw result.cause
		// SAFETY: each resolver was registered from this reference's typed query fixture.
		return structuredClone(result) as FunctionReturnType<F>
	}
	const client: Pick<ConvexClient, 'onUpdate' | 'query' | 'mutation'> = {
		query: (ref, args) =>
			new Promise((resolve, reject) => {
				if (closed) {
					reject(new SyncError('Test kit is closed'))
					return
				}
				const release = client.onUpdate(
					ref,
					args,
					(result) => {
						cleanup()
						resolve(result)
					},
					(cause) => {
						cleanup()
						reject(cause)
					},
				)
				const cancel = () => {
					cleanup()
					reject(new SyncError('Test kit is closed'))
				}
				function cleanup() {
					release()
					pendingReads.delete(cancel)
				}
				pendingReads.add(cancel)
			}),
		onUpdate(ref, args, receive, onError) {
			const name = getFunctionName(ref)
			const id = queryId(name, args)
			let active = true
			let generation = 0
			let current: FunctionReturnType<typeof ref> | undefined
			let currentError: Error | undefined
			const emit = async () => {
				const version = ++generation
				try {
					const result = await read(ref, args)
					if (active && !closed && version === generation && result !== loading) {
						currentError = undefined
						current = result
						remoteResults.set(id, result)
						receive(result)
					}
				} catch (cause) {
					if (active && !closed && version === generation) {
						currentError = cause instanceof Error ? cause : new SyncError(String(cause))
						onError?.(currentError)
					}
				}
			}
			let subscriptions = watches.get(name)
			if (!subscriptions) watches.set(name, (subscriptions = new Set()))
			subscriptions.add(emit)
			void emit()
			const release = () => {
				active = false
				subscriptions.delete(emit)
				if (!subscriptions.size) watches.delete(name)
			}
			return Object.assign(release, {
				unsubscribe: release,
				getCurrentValue: () => {
					if (currentError) throw currentError
					return current
				},
			})
		},
		async mutation(ref, args) {
			if (closed) throw new SyncError('Test kit is closed')
			const name = getFunctionName(ref)
			const recorded = calls.get(name) ?? []
			calls.set(name, recorded)
			recorded.push(structuredClone(args))
			const fixture = mutations.get(name)
			if (!fixture) throw new SyncError(`No mutation fixture for ${name}`)
			// SAFETY: each resolver was registered from this reference's typed mutation fixture.
			return structuredClone(await fixture(structuredClone(args))) as FunctionReturnType<typeof ref>
		},
	}
	if (options.confirmed !== undefined) {
		// Deterministic fixture evidence implements the same validated boundary as
		// the native SDK. It does not simulate token fetching or authenticate a scope.
		Object.assign(client, {
			close: () => {
				closed = true
			},
			connectionState: () => ({
				isWebSocketConnected: confirmed,
				connectionCount: confirmed ? 1 : 0,
				inflightMutations: 0,
			}),
			subscribeToConnectionState: (listener: () => void) => {
				connections.add(listener)
				return () => {
					connections.delete(listener)
				}
			},
			sync: {
				nextRequestId: 0,
				requestManager: {
					inflightRequests: new Map(),
					removeCompleted: () => new Map(),
				},
				notifyOnQueryResultChanges: () => {},
				hasSyncedPastLastReconnect: () => confirmed,
				addOnTransitionHandler: (listener: () => void) => {
					connections.add(listener)
					return () => {
						connections.delete(listener)
					}
				},
				state: {
					get identityVersion() {
						return options.auth && confirmed ? 1 : 0
					},
					queryId,
					hasAuth: () => confirmed,
				},
				remoteQuerySet: {
					timestamp: () => ({ lessThanOrEqual: () => true }),
					get version() {
						return { identity: options.auth && confirmed ? 1 : 0 }
					},
					remoteQueryResults: () => remoteResults,
				},
			},
		})
	}
	const kit = createKit({
		client,
		auth: options.auth ?? false,
		adapter,
		scope: options.scope === undefined ? 'cvx-kit/testing' : options.scope,
	})
	return {
		...kit,
		client,
		adapter,
		/** Release queued preview writes using confirmed, connected fixture evidence. */
		async confirm() {
			if (closed) throw new SyncError('Test kit is closed')
			confirmed = true
			for (const listener of connections) listener()
			await Promise.all([...watches.values()].flatMap((set) => [...set].map((emit) => emit())))
		},
		/** Replace a fixture and deliver it to every active subscription for that query. */
		async setQuery<K extends keyof Q>(alias: K, result: QueryFixture<Q[K]>) {
			if (closed) throw new SyncError('Test kit is closed')
			const name = getFunctionName(options.queries[alias])
			queries.set(name, resolver(result))
			await Promise.all([...(watches.get(name) ?? [])].map((emit) => emit()))
		},
		/** Attempts in invocation order, including rejected fixture handlers; returns a detached copy. */
		mutationCalls<K extends keyof M>(alias: K): FunctionArgs<M[K]>[] {
			const name = getFunctionName(options.mutations![alias])
			// SAFETY: calls are recorded under the exact registered mutation's function name.
			return structuredClone(calls.get(name) ?? []) as FunctionArgs<M[K]>[]
		},
		async close() {
			closed = true
			for (const cancel of pendingReads) cancel()
			await kit.close()
			watches.clear()
		},
	}
}

/** Withhold query results until a later setQuery update supplies data or an error. */
// SAFETY: preserve the sentinel's unique symbol type on the function property.
testKit.loading = loading as typeof loading
/** Deliver an explicit query failure through the client's normal error channel. */
testKit.error = (cause: Error) => new QueryError(cause)

function resolver(value: unknown): Resolver {
	if (value === loading || value instanceof QueryError) return () => value
	if (typeof value === 'function') {
		// SAFETY: the public mapped fixture types bind this callback to its registered function reference.
		return value as Resolver
	}
	const result = structuredClone(value)
	return () => structuredClone(result)
}
