/* oxlint-disable anti-slop/no-runtime-typeof -- Validate untrusted BroadcastChannel fields at the transport boundary. */
import { transactionalPersistence, emptySnapshotState, type SnapshotState } from './transactional'
import { validInvalidation, type SyncInvalidationChannel } from './channel'
import type { SyncPersistence } from './persistence'

export { PersistenceUnavailableError } from './unavailable'
import { PersistenceUnavailableError } from './unavailable'
export type BrowserPersistenceOptions = {
	name?: string
	indexedDB?: IDBFactory
	channel?: SyncInvalidationChannel
	openTimeoutMs?: number
	/** Deadline for each transaction, including waiting for another connection. Default 5 s. */
	operationTimeoutMs?: number
}
/** IndexedDB snapshots. No fallback occurs after this store is selected. */
export async function createBrowserPersistence(
	options: BrowserPersistenceOptions = {},
): Promise<SyncPersistence & { channel: SyncInvalidationChannel; close(): Promise<void> }> {
	const factory = options.indexedDB ?? globalThis.indexedDB
	if (!factory) throw new PersistenceUnavailableError('unsupported', 'IndexedDB is unavailable')
	const name = options.name ?? 'cvx-kit-sync'
	const operationTimeoutMs = options.operationTimeoutMs ?? 5000
	if (!Number.isSafeInteger(operationTimeoutMs) || operationTimeoutMs < 1)
		throw new Error('operationTimeoutMs must be a positive safe integer')
	let terminal: PersistenceUnavailableError | undefined
	const database = await new Promise<IDBDatabase>((resolve, reject) => {
		let settled = false
		const request = factory.open(name, 1)
		const timer = setTimeout(
			() => fail(new PersistenceUnavailableError('blocked', 'IndexedDB open did not complete')),
			options.openTimeoutMs ?? 5000,
		)
		function fail(error: Error) {
			if (settled) return
			settled = true
			clearTimeout(timer)
			reject(error)
		}
		timer.unref?.()
		request.onupgradeneeded = () => {
			if (settled) {
				request.transaction?.abort()
				return
			}
			request.result.createObjectStore('scopes')
		}
		request.onblocked = () =>
			fail(
				new PersistenceUnavailableError(
					'blocked',
					'IndexedDB upgrade is blocked by another connection',
				),
			)
		request.onerror = () =>
			fail(
				new PersistenceUnavailableError('unavailable', 'IndexedDB could not open', {
					cause: request.error,
				}),
			)
		request.onsuccess = () => {
			if (settled) {
				request.result.close()
				return
			}
			settled = true
			clearTimeout(timer)
			resolve(request.result)
		}
	}).catch((cause) => {
		if (cause instanceof PersistenceUnavailableError) throw cause
		throw new PersistenceUnavailableError('unavailable', 'IndexedDB could not open', { cause })
	})
	database.onversionchange = () => {
		terminal = new PersistenceUnavailableError(
			'versionchange',
			'IndexedDB changed or was deleted; close this session and reopen',
		)
		database.close()
	}
	database.onclose = () => {
		terminal ??= new PersistenceUnavailableError(
			'deleted',
			'IndexedDB connection was closed by the browser',
		)
	}
	const driver = transactionalPersistence({
		async run<T>(scope: string, change: (state: SnapshotState) => T): Promise<T> {
			if (terminal) throw terminal
			return new Promise<T>((resolve, reject) => {
				let result: T
				let failure: Error | undefined
				let tx: IDBTransaction
				try {
					tx = database.transaction('scopes', 'readwrite', { durability: 'strict' })
				} catch (cause) {
					reject(
						new PersistenceUnavailableError('closed', 'IndexedDB transaction could not start', {
							cause,
						}),
					)
					return
				}
				let settled = false
				const timer = setTimeout(() => {
					if (settled) return
					settled = true
					const error = new PersistenceUnavailableError(
						'timeout',
						'IndexedDB transaction deadline exceeded',
					)
					try {
						tx.abort()
					} catch {
						// A transaction whose outcome cannot be cancelled must not be reused for recovery.
						terminal = error
						database.close()
					}
					reject(error)
				}, operationTimeoutMs)
				timer.unref?.()
				tx.oncomplete = () => {
					clearTimeout(timer)
					if (!settled) {
						settled = true
						resolve(result)
					}
				}
				tx.onabort = () => {
					clearTimeout(timer)
					if (settled) return
					settled = true
					reject(
						failure ??
							new PersistenceUnavailableError(
								tx.error?.name === 'QuotaExceededError' ? 'quota' : 'unavailable',
								'IndexedDB transaction failed',
								{ cause: tx.error },
							),
					)
				}
				tx.onerror = () => {}
				const store = tx.objectStore('scopes')
				const read = store.get(scope)
				read.onsuccess = () => {
					if (settled) return
					try {
						// SAFETY: this database's private store is written only with SnapshotState envelopes.
						const state = (read.result as SnapshotState | undefined) ?? emptySnapshotState()
						const before = JSON.stringify(state)
						result = change(state)
						if (JSON.stringify(state) !== before) store.put(state, scope)
					} catch (cause) {
						failure =
							cause instanceof Error ? cause : new Error('IndexedDB callback failed', { cause })
						tx.abort()
					}
				}
			})
		},
	})
	let localChannel: ReturnType<typeof createBrowserInvalidationChannel> | undefined
	let channel: SyncInvalidationChannel
	try {
		channel = options.channel ?? (localChannel = createBrowserInvalidationChannel(name))
	} catch (error) {
		database.close()
		throw error
	}
	return {
		...driver,
		channel,
		async close() {
			terminal = new PersistenceUnavailableError('closed', 'IndexedDB driver is closed')
			database.close()
			localChannel?.close()
		},
	}
}
/** One bounded channel connection; storage markers remain the durable truth. */
export function createBrowserInvalidationChannel(
	name = 'cvx-kit-sync',
): SyncInvalidationChannel & { close(): void } {
	const listeners = new Set<Parameters<SyncInvalidationChannel['subscribe']>[0]>()
	if (!globalThis.BroadcastChannel)
		throw new PersistenceUnavailableError(
			'unsupported',
			'BroadcastChannel is unavailable; supply a host invalidation channel',
		)
	const channel = new BroadcastChannel('cvx-kit-sync:' + name)
	channel.onmessage = (event) => {
		// Validation includes each receiver's scope again in createSync.
		const data = event.data
		if (
			!(data instanceof Object) ||
			!('scope' in data) ||
			typeof data.scope !== 'string' ||
			!validInvalidation(data, data.scope)
		)
			return
		for (const receive of new Set(listeners)) receive(data)
	}
	return {
		publish(message) {
			channel.postMessage(message)
			for (const receive of new Set(listeners)) receive(message)
		},
		subscribe(receive) {
			listeners.add(receive)
			return () => {
				listeners.delete(receive)
			}
		},
		close() {
			listeners.clear()
			channel.close()
		},
	}
}
