import { eraseFrom } from './storage-protocol'
import { SyncError } from './errors'
import { normalizeError } from '../normalize-error'
import type { SyncPersistence } from './persistence'
import type { SyncInvalidation, SyncInvalidationChannel } from './channel'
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
	const notices: SyncInvalidation[] = []
	const invalidations: SyncInvalidationChannel = {
		publish(message) {
			if (driver) (channel ?? driver.channel)?.publish(message)
			else if (!cancelled) notices.push(message)
		},
		subscribe(receive) {
			let active = true
			let off: (() => void) | undefined
			const connect = (value: SyncPersistence) => {
				if (active) {
					const primary = (channel ?? value.channel)?.subscribe(receive)
					// A host channel override must not hide a driver's local lifetime fence.
					let retirement: (() => void) | undefined
					try {
						retirement =
							channel && value.channel !== channel
								? value.channel?.subscribe((message) => {
										if (message.kind === 'retire') receive(message)
									})
								: undefined
					} catch (cause) {
						try {
							primary?.()
						} catch (cleanup) {
							throw normalizeError(
								new AggregateError([cause, cleanup], 'Channel attachment and rollback failed', {
									cause,
								}),
								'CHANNEL_SUBSCRIBE_FAILED',
							)
						}
						throw normalizeError(cause, 'CHANNEL_SUBSCRIBE_FAILED')
					}
					let stopped = false
					off = () => {
						if (stopped) return
						stopped = true
						const failures: unknown[] = []
						for (const release of [primary, retirement]) {
							try {
								release?.()
							} catch (cause) {
								failures.push(cause)
							}
						}
						if (failures.length)
							throw normalizeError(
								failures.length === 1
									? failures[0]
									: new AggregateError(failures, 'Channel cleanup failed'),
								'CHANNEL_UNSUBSCRIBE_FAILED',
							)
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
		eraseIncompatibleStorage: () => eraseFrom(input),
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
			const connected = opening.then((value) => {
				if (cancelled) return
				channelDriver = value
				for (const connect of subscribers) connect(value)
				subscribers.clear()
			})
			void connected.catch(reject)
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
					return connected.then(() => opening)
				})
				.then((value) => {
					try {
						if (cancelled) return
						onResolved?.(value)
						value = scope === undefined ? value : bindScopePersistence(value, scope)
						try {
							for (const message of notices) (channel ?? value.channel)?.publish(message)
						} catch (cause) {
							throw normalizeError(cause, 'CHANNEL_PUBLISH_FAILED')
						} finally {
							notices.length = 0
						}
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
			notices.length = 0
			reject(cause)
			return true
		},
	}
}
