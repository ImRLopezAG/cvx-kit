import { eraseOnProtocolMismatch, eraseFrom } from './storage-protocol'
import { SyncError } from './errors'
import { normalizeError } from '../normalize-error'
import type { SyncPersistence } from './persistence'
import type { SyncInvalidationChannel } from './channel'
import { createMemoryInvalidationChannel, validInvalidation } from './channel'

const scopeBindings = new WeakMap<SyncPersistence, (scope: string) => SyncPersistence>()
/** Bind a kit session to one activation, even when its registry is reused. */
export const bindScopePersistence = (adapter: SyncPersistence, scope: string) =>
	scopeBindings.get(adapter)?.(scope) ?? adapter

const activeChecks = new WeakMap<SyncPersistence, (scope: string, epoch: number) => Promise<void>>()
/** Validate the captured registry lifetime durably, independently of opening hooks.
 * A bound metadata read compares the epoch atomically and also rejects a retired
 * scope captured after its retirement (whose current epoch still matches). */
export function checkScopeActive(
	adapter: SyncPersistence,
	scope: string,
	epoch: number | Promise<number>,
) {
	const check = activeChecks.get(adapter)
	return check && Promise.resolve(epoch).then((bound) => check(scope, bound))
}

/** Cache open-time authority; successful publication checks are synchronous.
 * Registry scopeEpoch resolves only after its durable ACTIVE check passes. */
export function scopePublicationCheck(epoch: Promise<number>) {
	let ready = false
	const pending = epoch.then(() => {
		ready = true
	})
	void pending.catch(() => {})
	return () => (ready ? undefined : pending)
}

const localChannels = new WeakMap<SyncPersistence, SyncInvalidationChannel>()

/** A superseded scope belongs to a newer sign-in; resolve that sign-in before opening. */
export interface ScopeCleanupResult {
	purged: string[]
	superseded: string[]
	code?: 'STORAGE_ERASED'
	storageErased?: true
}

/** A retired session stays fenced; explicit activation starts a fresh lifetime. */
export class ScopeRetiredError extends Error {
	readonly code = 'SCOPE_RETIRED'
	constructor(readonly storageReplaced = false) {
		super('The scope has been retired; activate it before opening a new session')
		this.name = 'ScopeRetiredError'
	}
}

type OpenedScopeOptions = {
	deployment: string
	channel?: SyncInvalidationChannel
}
type OpenedScopeRegistry = ReturnType<typeof resolvedScopeRegistry>
type PromisedScopeRegistry = Omit<OpenedScopeRegistry, 'adapter' | 'close'> & {
	adapter: Promise<SyncPersistence> & Pick<SyncPersistence, 'eraseIncompatibleStorage'>
	close(): Promise<void>
}

/** Track every opened scope, including viewers whose logout cleanup never ran.
 * Pass adapter to the kit. Promised inputs resolve lazily on explicit registry/kit use.
 * Only authoritative confirmation permits purgeOtherScopes; a saved scope hint may
 * open provisional reads but must never authorize cleanup. Scope IDs must include
 * the deployment when deployments share a storage backend.
 */
export function openedScopeRegistry<T extends SyncPersistence | PromiseLike<SyncPersistence>>(
	options: OpenedScopeOptions & { adapter: T },
): T extends SyncPersistence ? OpenedScopeRegistry : PromisedScopeRegistry
export function openedScopeRegistry(
	options: OpenedScopeOptions & { adapter: SyncPersistence },
): OpenedScopeRegistry
export function openedScopeRegistry(
	options: OpenedScopeOptions & { adapter: SyncPersistence | PromiseLike<SyncPersistence> },
): OpenedScopeRegistry | PromisedScopeRegistry {
	const input = options.adapter
	if (!('then' in input)) return resolvedScopeRegistry({ ...options, adapter: input })
	// Observe native rejections without consuming lazy Promise-compatible adapters.
	if (input instanceof Promise) void input.catch(() => {})
	let pending: Promise<OpenedScopeRegistry> | undefined
	let closed = false
	let stopped = false
	let stopError: Error | undefined
	const stop = (registry: OpenedScopeRegistry) => {
		if (stopped) {
			if (stopError) throw stopError
			return
		}
		stopped = true
		try {
			registry.close()
		} catch (cause) {
			stopError = normalizeError(cause, 'SCOPE_REGISTRY_CLOSE_FAILED')
			throw stopError
		}
	}
	const start = () =>
		(pending ??= Promise.resolve(input).then((raw) => {
			const registry = resolvedScopeRegistry({ ...options, adapter: raw }, (error) => {
				stopError = error
			})
			if (closed) stop(registry)
			return registry
		}))
	let adapter: Promise<SyncPersistence> | undefined
	const driver = () => (adapter ??= start().then((registry) => registry.adapter))
	return {
		adapter: {
			eraseIncompatibleStorage: () => eraseFrom(input),
			// oxlint-disable-next-line unicorn/no-thenable -- Preserve declaration-time SSR laziness, matching indexedDbAdapter.
			then: (resolve, reject) => driver().then(resolve, reject),
			catch: (reject) => driver().catch(reject),
			finally: (done) => driver().finally(done),
			[Symbol.toStringTag]: 'Promise',
		},
		register: (scope) => start().then((registry) => registry.register(scope)),
		activate: (scope) => start().then((registry) => registry.activate(scope)),
		scopes: () => start().then((registry) => registry.scopes()),
		purgeOtherScopes: async (keep) => {
			cleanupScopeIds(keep)
			const result = await eraseOnProtocolMismatch(
				{ eraseIncompatibleStorage: () => eraseFrom(input) },
				() => start().then((registry) => registry.purgeOtherScopes(keep)),
			)
			return 'storageErased' in result ? { purged: [], superseded: [], ...result } : result
		},
		async close() {
			closed = true
			// Failed opening rolls back acquired subscriptions. Preserve the operation's
			// error (including erasure receipts) when close runs in a finally handler.
			const registry = await pending?.catch(() => undefined)
			if (registry) stop(registry)
			if (stopError) throw stopError
		},
	}
}

function resolvedScopeRegistry(
	options: OpenedScopeOptions & { adapter: SyncPersistence },
	cleanupFailed?: (error: Error) => void,
) {
	const { adapter: raw, deployment } = options
	const registry = raw.scopeRegistry
	if (!registry || !raw.withScopeEpoch)
		throw new SyncError('The adapter must support atomic scope epoch binding')
	let channel = options.channel ?? raw.channel ?? localChannels.get(raw)
	if (!channel) {
		channel = createMemoryInvalidationChannel()
		localChannels.set(raw, channel)
	}
	const registrations = new Map<string, Promise<void>>()
	const retired = new Set<string>()
	const lifetimes = new Map<string, object>()
	const replacedLifetimes = new WeakSet<object>()
	const lifetime = (scope: string) => {
		let value = lifetimes.get(scope)
		if (!value) lifetimes.set(scope, (value = {}))
		return value
	}
	const epochs = new Map<string, number>()
	const drivers = new Map<string, { epoch: number; driver: SyncPersistence }>()
	const retirements = new Map<string, number>()
	const origin = crypto.randomUUID()
	function subscribe(receive: Parameters<SyncInvalidationChannel['subscribe']>[0]) {
		const off = channel!.subscribe(receive)
		// A host channel replaces peer transport, not this connection's lifecycle.
		let offStorage: (() => void) | undefined
		try {
			offStorage = raw.channel !== channel
				? raw.channel?.subscribe((message) => {
						if (message.kind === 'retire' && message.storageReplaced) receive(message)
					})
				: undefined
		} catch (cause) {
			try {
				off()
			} catch (cleanup) {
				const error = normalizeError(
					new AggregateError([cause, cleanup], 'Channel attachment and rollback failed', { cause }),
					'CHANNEL_SUBSCRIBE_FAILED',
				)
				cleanupFailed?.(error)
				throw error
			}
			throw normalizeError(cause, 'CHANNEL_SUBSCRIBE_FAILED')
		}
		let released = false
		let releaseError: Error | undefined
		return () => {
			if (!released) {
				released = true
				const errors: unknown[] = []
				for (const release of [off, offStorage]) {
					try {
						release?.()
					} catch (cause) {
						errors.push(cause)
					}
				}
				if (errors.length)
					releaseError = normalizeError(
						errors.length === 1
							? errors[0]
							: new AggregateError(errors, 'Channel releases failed', { cause: errors[0] }),
						'CHANNEL_UNSUBSCRIBE_FAILED',
					)
			}
			if (releaseError) throw releaseError
		}
	}
	const unsubscribe = subscribe((message) => {
		if (
			message.origin !== origin &&
			validInvalidation(message, message.scope) &&
			message.kind === 'retire'
		) {
			retirements.set(message.scope, Math.max(retirements.get(message.scope) ?? 0, message.epoch))
			const epoch = epochs.get(message.scope)
			if (epoch !== undefined && message.epoch > epoch) {
				retired.add(message.scope)
				if (message.storageReplaced) replacedLifetimes.add(lifetime(message.scope))
			}
		}
	})
	function assertActive(scope: string, token = lifetime(scope)) {
		if (retired.has(scope) || token !== lifetime(scope))
			throw new ScopeRetiredError(replacedLifetimes.has(token))
	}
	function register(scope: string) {
		let pending = registrations.get(scope)
		if (!pending) {
			// Start the epoch snapshot before any registration await can cross a retirement.
			pending = registry!
				.epoch(scope)
				.catch((error) => {
					// Never retry a failed lifetime snapshot past an intervening retirement.
					retired.add(scope)
					throw error
				})
				.then(async (epoch) => {
					epochs.set(scope, epoch)
					drivers.set(scope, { epoch, driver: raw.withScopeEpoch!(scope, epoch) })
					if ((retirements.get(scope) ?? 0) > epoch) retired.add(scope)
					await registry!.register(deployment, scope)
				})
				.catch((error) => {
					if (!retired.has(scope)) registrations.delete(scope)
					throw error
				})
			registrations.set(scope, pending)
		}
		return pending
	}
	async function ready(scope: string, token = lifetime(scope)) {
		assertActive(scope, token)
		await register(scope)
		assertActive(scope, token)
	}
	const localRetirements = new Set<Parameters<SyncInvalidationChannel['subscribe']>[0]>()
	const sessionChannel: SyncInvalidationChannel = {
		publish: (message) => channel.publish(message),
		subscribe(receive) {
			localRetirements.add(receive)
			const off = subscribe(receive)
			return () => {
				localRetirements.delete(receive)
				off()
			}
		},
	}
	function makeAdapter(boundScope?: string) {
		const token = boundScope === undefined ? undefined : lifetime(boundScope)
		let bound: { epoch: number; driver: SyncPersistence } | undefined
		async function effect<T>(
			scope: string,
			run: (value: SyncPersistence) => Promise<T>,
		): Promise<T> {
			await ready(scope, token ?? lifetime(scope))
			const binding =
				boundScope === undefined ? drivers.get(scope)! : (bound ??= drivers.get(boundScope)!)
			const expected = binding.epoch
			const value = binding.driver
			try {
				return await run(value)
			} catch (cause) {
				if (cause instanceof ScopeRetiredError) {
					if (epochs.get(scope) === expected) retired.add(scope)
					const message = {
						scope,
						identity: null,
						kind: 'retire' as const,
						origin,
						epoch: expected + 1,
						storageReplaced: cause.storageReplaced,
					}
					for (const receive of localRetirements) receive(message)
				}
				throw cause
			}
		}
		const adapter: SyncPersistence = {
			...raw,
			channel: sessionChannel,
			handoff: (scope, invoke) =>
				effect(scope, async (value) => {
					let result!: ReturnType<typeof invoke>
					await value.outbox!(
						scope,
						() => {
							result = invoke()
						},
						{},
					)
					return result
				}),
			scopeEpoch: async (scope) => {
				await register(scope)
				const epoch = epochs.get(scope)!
				await checkScopeActive(adapter, scope, epoch)
				return epoch
			},
			read: (scope, ...args) => effect(scope, (value) => value.read(scope, ...args)),
			write: (scope, ...args) => effect(scope, (value) => value.write(scope, ...args)),
			remove: (scope, ...args) => effect(scope, (value) => value.remove(scope, ...args)),
			purge: (scope) => effect(scope, (value) => value.purge(scope)),
			entries: (scope) => effect(scope, (value) => value.entries(scope)),
			mark: (scope, ...args) => effect(scope, (value) => value.mark(scope, ...args)),
			markerVersions: (scope) => effect(scope, (value) => value.markerVersions(scope)),
			pending: (scope) => effect(scope, (value) => value.pending(scope)),
			unmark: (scope, ...args) => effect(scope, (value) => value.unmark(scope, ...args)),
		}
		if (raw.outbox)
			adapter.outbox = (scope, change, select) =>
				effect(scope, (value) => value.outbox!(scope, change, select))

		activeChecks.set(adapter, async (scope, epoch) => {
			const captured = token ?? lifetime(scope)
			assertActive(scope, captured)
			try {
				const pending = await raw.withScopeEpoch!(scope, epoch).pending(scope)
				if (pending.includes(null)) throw new ScopeRetiredError()
				assertActive(scope, captured)
			} catch (cause) {
				if (cause instanceof ScopeRetiredError && epochs.get(scope) === epoch) retired.add(scope)
				throw cause
			}
		})
		return adapter
	}
	const adapter = makeAdapter()
	scopeBindings.set(adapter, makeAdapter)
	return {
		adapter,
		register,
		/** Call after authoritative sign-in, before opening a new session for this scope. */
		async activate(scope: string) {
			await register(scope)
			const result = await registry.transition(scope, 'activate')
			if (!result) throw new ScopeRetiredError()
			if (retired.has(scope) || result.epoch !== epochs.get(scope)) {
				lifetimes.set(scope, {})
				retired.delete(scope)
			}
			epochs.set(scope, result.epoch)
			drivers.set(scope, { epoch: result.epoch, driver: raw.withScopeEpoch!(scope, result.epoch) })
			if (result.retirementEpoch !== undefined)
				channel.publish({
					scope,
					identity: null,
					kind: 'retire',
					origin,
					epoch: result.retirementEpoch,
				})
		},
		/** Release the channel subscription after closing all kits using this wrapper. */
		close: unsubscribe,
		scopes: () => registry.list(deployment),
		/** Keep only authoritatively confirmed scopes. Never pass a convenience hint.
		 * Do not open if superseded is nonempty: resolve the competing sign-in instead.
		 * Purged scopes are fenced on disk and notified through the channel. Native
		 * invocation holds the epoch-checked transaction; only already invoked work survives.
		 */
		async purgeOtherScopes(options: {
			keep: string | readonly [string, ...string[]]
		}): Promise<ScopeCleanupResult> {
			const ids = cleanupScopeIds(options)
			const retained = new Set(ids)
			const receipt: ScopeCleanupResult = { purged: [], superseded: [] }
			const result = await eraseOnProtocolMismatch(adapter, async () => {
				await Promise.all(registrations.values())
				for (const scope of await registry.list(deployment)) {
					if (retained.has(scope)) continue
					retired.add(scope)
					const expectedEpoch = await registry.epoch(scope)
					const result = await registry.transition(scope, 'retire', expectedEpoch)
					if (result?.storageErased)
						return { ...receipt, code: result.code, storageErased: true as const }
					if (result) {
						receipt.purged.push(scope)
						channel.publish({ scope, identity: null, kind: 'retire', origin, epoch: result.epoch })
					} else receipt.superseded.push(scope)
				}
				return receipt
			})
			return { ...receipt, ...result }
		},
	}
}

function cleanupScopeIds(options: { keep: string | readonly [string, ...string[]] }) {
	const keep = options?.keep
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Normalize the public confirmed-scope option before any destructive fallback.
	const ids = typeof keep === 'string' ? [keep] : keep
	if (!ids?.length || ids.some((id) => !id.trim()))
		throw new SyncError('Destructive cleanup requires a nonempty confirmed scope to keep')
	return ids
}
