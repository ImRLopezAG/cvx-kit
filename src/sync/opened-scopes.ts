import type { SyncPersistence } from './persistence'
import type { SyncInvalidationChannel } from './channel'
import { createMemoryInvalidationChannel } from './channel'

const localChannels = new WeakMap<SyncPersistence, SyncInvalidationChannel>()

/** A lifetime fence; opening a new viewer requires a new registry wrapper. */
export class ScopeRetiredError extends Error {
	constructor() {
		super('The scope has been retired; open a new registry for the next session')
		this.name = 'ScopeRetiredError'
	}
}

/** Track every opened scope, including viewers whose logout cleanup never ran.
 * Pass adapter to the kit; await purgeOtherScopes before opening the next viewer.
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
	const origin = crypto.randomUUID()
	const unsubscribe = channel.subscribe((message) => {
		if (message.origin !== origin && message.kind === 'retire' && message.identity === null)
			retired.add(message.scope)
	})
	function assertActive(scope: string) {
		if (retired.has(scope)) throw new ScopeRetiredError()
	}
	function register(scope: string) {
		let pending = registrations.get(scope)
		if (!pending) {
			pending = registry!.register(deployment, scope).catch((error) => {
				registrations.delete(scope)
				throw error
			})
			registrations.set(scope, pending)
		}
		return pending
	}
	async function ready(scope: string) {
		assertActive(scope)
		await register(scope)
		assertActive(scope)
	}
	const adapter: SyncPersistence = {
		...raw,
		channel,
		async read(scope, ...args) {
			await register(scope)
			if (retired.has(scope)) return
			const result = await raw.read(scope, ...args)
			return retired.has(scope) ? undefined : result
		},
		async write(scope, ...args) {
			await ready(scope)
			return raw.write(scope, ...args)
		},
		async remove(scope, ...args) {
			await register(scope)
			return raw.remove(scope, ...args)
		},
		async purge(scope) {
			await register(scope)
			return raw.purge(scope)
		},
		async entries(scope) {
			await register(scope)
			if (retired.has(scope)) return []
			const result = await raw.entries(scope)
			return retired.has(scope) ? [] : result
		},
		async mark(scope, ...args) {
			await ready(scope)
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
			if (!retired.has(scope)) return raw.unmark(scope, ...args)
		},
	}
	// Retain the generic callback result without changing optional outbox capability.
	if (raw.outbox)
		adapter.outbox = async (scope, change, select) => {
			await ready(scope)
			return raw.outbox!(
				scope,
				(state) => {
					assertActive(scope)
					return change(state)
				},
				select,
			)
		}
	return {
		adapter,
		register,
		/** Call only after authoritative sign-in, before opening a kit on this fresh wrapper. */
		async activate(scope: string) {
			await ready(scope)
			const held = await raw.outbox?.(scope, (state) => state.holdCause === 'retired')
			if (!held && !(await raw.pending(scope)).includes(null)) return
			assertActive(scope)
			const receipt = await raw.mark(scope, null)
			await raw.outbox?.(scope, (state) => {
				assertActive(scope)
				if (!state.held) {
					state.held = true
					state.holdCause = 'retired'
				}
			})
			channel.publish({ scope, identity: null, kind: 'retire', origin })
			await raw.purge(scope)
			await raw.outbox?.(scope, (state) => {
				assertActive(scope)
				state.entries = []
				state.failed = []
				if (state.holdCause === 'retired') {
					state.held = false
					delete state.holdCause
				}
			})
			assertActive(scope)
			const generation = receipt?.find((marker) => marker.key === null)?.generation
			if (generation !== undefined) await raw.unmark(scope, null, generation)
		},
		/** Release the channel subscription after closing all kits using this wrapper. */
		close: unsubscribe,
		scopes: () => registry.list(deployment),
		async purgeOtherScopes({ keep = [] }: { keep?: string | readonly string[] } = {}) {
			// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Normalize the public single-ID or ID-list option.
			const retained = new Set(typeof keep === 'string' ? [keep] : keep)
			await Promise.all(registrations.values())
			for (const scope of await registry.list(deployment)) {
				if (retained.has(scope)) continue
				retired.add(scope)
				await raw.mark(scope, null)
				await raw.outbox?.(scope, (state) => {
					state.held = true
					state.holdCause = 'retired'
				})
				channel.publish({ scope, identity: null, kind: 'retire', origin })
				await raw.purge(scope)
				await raw.outbox?.(scope, (state) => {
					state.entries = []
					state.failed = []
					state.held = true
					state.holdCause = 'retired'
				})
			}
		},
	}
}
