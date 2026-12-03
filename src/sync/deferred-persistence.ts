import { SyncError } from './errors'
import type { SyncPersistence } from './persistence'
import type { SyncInvalidationChannel } from './channel'
import { ScopeRetiredError, bindScopePersistence } from './opened-scopes'

/** Schedule session recovery at declaration time, but cross the storage boundary only on use. */
export function deferredPersistence(
	input: SyncPersistence | Promise<SyncPersistence>,
	channel?: SyncInvalidationChannel,
	beforeOpen?: () => void | Promise<void>,
	scope?: string,
	onResolved?: (driver: SyncPersistence) => void,
) {
	// Native promises already run independently. Observe failures without consuming lazy thenables.
	if (input instanceof Promise) void input.catch(() => {})
	let resolve!: (driver: SyncPersistence) => void
	let reject!: (cause: unknown) => void
	let driver: SyncPersistence | undefined
	let started = false
	let cancelled = false
	let preparationFailed = false
	let channelDriver: SyncPersistence | undefined
	const ready = new Promise<SyncPersistence>((yes, no) => {
		resolve = yes
		reject = no
	})
	void ready.catch(() => {})
	const subscribers = new Set<(value: SyncPersistence) => void>()
	const invalidations: SyncInvalidationChannel = {
		publish(message) {
			if (driver) (channel ?? driver.channel)?.publish(message)
			else void ready.then((value) => (channel ?? value.channel)?.publish(message)).catch(() => {})
		},
		subscribe(receive) {
			let active = true
			let off: (() => void) | undefined
			const connect = (value: SyncPersistence) => {
				if (active) {
					const primary = (channel ?? value.channel)?.subscribe(receive)
					// A host channel override must not hide a driver's local lifetime fence.
					const retirement =
						channel && value.channel !== channel
							? value.channel?.subscribe((message) => {
									if (message.kind === 'retire') receive(message)
								})
							: undefined
					off = () => {
						primary?.()
						retirement?.()
					}
				}
			}
			if (channelDriver) connect(channelDriver)
			else subscribers.add(connect)
			return () => {
				active = false
				subscribers.delete(connect)
				off?.()
			}
		},
	}
	const adapter: SyncPersistence = {
		get durability() {
			return driver?.durability
		},
		channel: invalidations,
		eraseIncompatibleStorage: () =>
			Promise.resolve(input).then((value) => value.eraseIncompatibleStorage?.()),
		get handoff() {
			return driver?.handoff
		},
		scopeEpoch: (scope) =>
			ready.then((value) => value.scopeEpoch?.(scope) ?? value.scopeRegistry?.epoch(scope) ?? 0),
		reopen: () => ready.then((value) => value.reopen?.()),
		outbox: (scope, change, select) =>
			ready.then((value) => {
				if (!value.outbox) throw new SyncError('The adapter must support atomic outbox records')
				return value.outbox(scope, change, select)
			}),
		read: (...args) => ready.then((value) => value.read(...args)),
		write: (...args) => ready.then((value) => value.write(...args)),
		remove: (...args) => ready.then((value) => value.remove(...args)),
		purge: (...args) => ready.then((value) => value.purge(...args)),
		entries: (...args) => ready.then((value) => value.entries(...args)),
		mark: (...args) => ready.then((value) => value.mark(...args)),
		markerVersions: (...args) => ready.then((value) => value.markerVersions(...args)),
		pending: (...args) => ready.then((value) => value.pending(...args)),
		unmark: (...args) => ready.then((value) => value.unmark(...args)),
	}
	const prepared = ready.then(() => {})
	void prepared.catch(() => {})
	return {
		get cancelled() {
			return cancelled
		},
		get preparationFailed() {
			return preparationFailed
		},
		adapter,
		prepared,
		start() {
			if (started || cancelled) return
			started = true
			const opening = Promise.resolve(input)
			// Retirement observation must not wait for confirmed opening hooks.
			void opening
				.then((value) => {
					if (cancelled) return
					channelDriver = value
					for (const connect of subscribers) connect(value)
					subscribers.clear()
				})
				.catch(() => {})
			void Promise.resolve()
				.then(async () => {
					try {
						if (cancelled) return
						await beforeOpen?.()
					} catch (cause) {
						preparationFailed = true
						throw cause
					}
				})
				.then(() => {
					if (cancelled) throw new ScopeRetiredError()
					return opening
				})
				.then((value) => {
					try {
						if (cancelled) return
						onResolved?.(value)
						value = scope === undefined ? value : bindScopePersistence(value, scope)
						driver = value
						resolve(value)
					} catch (cause) {
						reject(cause)
					}
				}, reject)
		},
		cancelUnused(cause: unknown = new ScopeRetiredError()) {
			if (driver || cancelled) return false
			cancelled = true
			reject(cause)
			return true
		},
	}
}
