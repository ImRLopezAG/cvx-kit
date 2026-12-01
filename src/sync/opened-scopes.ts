import type { SyncPersistence } from './persistence'
import type { SyncInvalidationChannel } from './channel'
import { createMemoryInvalidationChannel, validInvalidation } from './channel'

const scopeBindings = new WeakMap<SyncPersistence, (scope: string) => SyncPersistence>()
/** Bind a kit session to one activation, even when its registry is reused. */
export const bindScopePersistence = (adapter: SyncPersistence, scope: string) =>
	scopeBindings.get(adapter)?.(scope) ?? adapter

const localChannels = new WeakMap<SyncPersistence, SyncInvalidationChannel>()

/** A superseded scope belongs to a newer sign-in; resolve that sign-in before opening. */
export interface ScopeCleanupResult {
	purged: string[]
	superseded: string[]
}

/** A retired session stays fenced; explicit activation starts a fresh lifetime. */
export class ScopeRetiredError extends Error {
	constructor() {
		super('The scope has been retired; activate it before opening a new session')
		this.name = 'ScopeRetiredError'
	}
}

/** Track every opened scope, including viewers whose logout cleanup never ran.
 * Pass adapter to the kit. Only authoritative confirmation permits purgeOtherScopes;
 * a saved scope hint may open provisional reads but must never authorize cleanup.
 * Scope IDs must include the deployment when deployments share a storage backend.
 */
export function openedScopeRegistry(options: {
	adapter: SyncPersistence
	deployment: string
	channel?: SyncInvalidationChannel
}) {
	const { adapter: raw, deployment } = options
	const registry = raw.scopeRegistry
	if (!registry) throw new Error('The adapter must support the opened scope registry')
	let channel = options.channel ?? raw.channel ?? localChannels.get(raw)
	if (!channel) {
		channel = createMemoryInvalidationChannel()
		localChannels.set(raw, channel)
	}
	const registrations = new Map<string, Promise<void>>()
	const retired = new Set<string>()
	const lifetimes = new Map<string, object>()
	const lifetime = (scope: string) => {
		let value = lifetimes.get(scope)
		if (!value) lifetimes.set(scope, (value = {}))
		return value
	}
	const epochs = new Map<string, number>()
	const retirements = new Map<string, number>()
	const origin = crypto.randomUUID()
	const unsubscribe = channel.subscribe((message) => {
		if (
			message.origin !== origin &&
			validInvalidation(message, message.scope) &&
			message.kind === 'retire'
		) {
			retirements.set(message.scope, Math.max(retirements.get(message.scope) ?? 0, message.epoch))
			const epoch = epochs.get(message.scope)
			if (epoch !== undefined && message.epoch > epoch) retired.add(message.scope)
		}
	})
	function assertActive(scope: string, token = lifetime(scope)) {
		if (retired.has(scope) || token !== lifetime(scope)) throw new ScopeRetiredError()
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
	function makeAdapter(boundScope?: string) {
		const token = boundScope === undefined ? undefined : lifetime(boundScope)
		const adapter: SyncPersistence = {
			...raw,
			channel,
			scopeEpoch: async (scope) => {
				await register(scope)
				return epochs.get(scope)!
			},
			async read(scope, ...args) {
				await register(scope)
				if (retired.has(scope) || (token && token !== lifetime(scope))) return
				const result = await raw.read(scope, ...args)
				return retired.has(scope) || (token && token !== lifetime(scope)) ? undefined : result
			},
			async write(scope, ...args) {
				await ready(scope, token ?? lifetime(scope))
				return raw.write(scope, ...args)
			},
			async remove(scope, ...args) {
				await ready(scope, token ?? lifetime(scope))
				return raw.remove(scope, ...args)
			},
			async purge(scope) {
				await ready(scope, token ?? lifetime(scope))
				return raw.purge(scope)
			},
			async entries(scope) {
				await register(scope)
				if (retired.has(scope) || (token && token !== lifetime(scope))) return []
				const result = await raw.entries(scope)
				return retired.has(scope) || (token && token !== lifetime(scope)) ? [] : result
			},
			async mark(scope, ...args) {
				await ready(scope, token ?? lifetime(scope))
				return raw.mark(scope, ...args)
			},
			async markerVersions(scope) {
				await register(scope)
				return raw.markerVersions(scope)
			},
			async pending(scope) {
				await register(scope)
				return raw.pending(scope)
			},
			async unmark(scope, ...args) {
				await register(scope)
				if (!retired.has(scope) && (!token || token === lifetime(scope)))
					return raw.unmark(scope, ...args)
			},
		}
		// Retain the generic callback result without changing optional outbox capability.
		if (raw.outbox)
			adapter.outbox = async (scope, change, select) => {
				const current = token ?? lifetime(scope)
				await ready(scope, current)
				return raw.outbox!(
					scope,
					(state) => {
						assertActive(scope, current)
						return change(state)
					},
					select,
				)
			}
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
		 * Purged scopes are fenced on disk and notified through the channel. A tab with
		 * a reserved send can still deliver it before receiving that notification.
		 */
		async purgeOtherScopes(options: {
			keep: string | readonly [string, ...string[]]
		}): Promise<ScopeCleanupResult> {
			const keep = options?.keep
			// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Normalize the public single-ID or nonempty ID-list option.
			const ids = typeof keep === 'string' ? [keep] : keep
			if (!ids?.length || ids.some((id) => !id.trim()))
				throw new Error('Destructive cleanup requires a nonempty confirmed scope to keep')
			const retained = new Set(ids)
			const receipt: ScopeCleanupResult = { purged: [], superseded: [] }
			await Promise.all(registrations.values())
			for (const scope of await registry.list(deployment)) {
				if (retained.has(scope)) continue
				retired.add(scope)
				const expectedEpoch = await registry.epoch(scope)
				const result = await registry.transition(scope, 'retire', expectedEpoch)
				if (result) {
					receipt.purged.push(scope)
					channel.publish({ scope, identity: null, kind: 'retire', origin, epoch: result.epoch })
				} else receipt.superseded.push(scope)
			}
			return receipt
		},
	}
}
