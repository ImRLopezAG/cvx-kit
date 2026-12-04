import {
	assertStorageProtocol,
	storageProtocol,
	storageErased,
	eraseOnProtocolMismatch,
} from './storage-protocol'
import { SyncError } from './errors'
import { ScopeRetiredError } from './opened-scopes'
import {
	emptyOutboxMeta,
	planOutbox,
	type OutboxSelection,
	type OutboxRecord,
	type OutboxMeta,
} from './outbox-records'
import type { SyncOutboxState } from './outbox-state'
import { transactionalPersistence, emptySnapshotState, type SnapshotState } from './transactional'
import type { SyncInvalidationChannel } from './channel'
import {
	planScopeTransition,
	type ScopeTransitionResult,
	type SyncPersistence,
} from './persistence'

import { PersistenceUnavailableError, StorageErasurePendingError } from './unavailable'
import type { BrowserPersistenceOptions } from './browser'
import { createBrowserInvalidationChannel } from './browser-channel'

type ScopeTransitionOperation = {
	kind: 'activate' | 'retire'
	expectedEpoch?: number
	result?: ScopeTransitionResult
}
export async function openIndexedDbAdapter(options: BrowserPersistenceOptions): Promise<
	SyncPersistence & {
		channel: SyncInvalidationChannel
		reopen(): Promise<void>
		close(): Promise<void>
	}
> {
	const factory = options.indexedDB ?? globalThis.indexedDB
	if (!factory) throw new PersistenceUnavailableError('unsupported', 'IndexedDB is unavailable')
	const name = options.name ?? 'cvx-kit-sync'
	const operationTimeoutMs = options.operationTimeoutMs ?? 5000
	if (!Number.isSafeInteger(operationTimeoutMs) || operationTimeoutMs < 1)
		throw new SyncError('operationTimeoutMs must be a positive safe integer')
	let terminal: PersistenceUnavailableError | undefined
	let closed = false
	let reopening: Promise<void> | undefined
	let connectionGeneration = 0
	const boundEpochs = new Map<string, number>()
	const storageOrigin = crypto.randomUUID()
	const connectionListeners = new Set<Parameters<SyncInvalidationChannel['subscribe']>[0]>()
	function notifyReplacement() {
		// These epochs fence this connection, not a durable scope transition. Never
		// broadcast them to a new connection that may already have recovered.
		for (const [scope, epoch] of boundEpochs)
			for (const receive of new Set(connectionListeners))
				receive({
					scope,
					identity: null,
					kind: 'retire',
					origin: storageOrigin,
					epoch: epoch + 1,
					storageReplaced: true,
				})
		boundEpochs.clear()
	}
	function validateSchema(connection: IDBDatabase) {
		const tx = connection.transaction(['scopes', 'outbox'], 'readonly')
		for (const name of ['scopes', 'outbox']) {
			const store = tx.objectStore(name)
			if (store.keyPath !== null || store.autoIncrement)
				throw new SyncError('Sync stores require out-of-line keys without auto-increment')
		}
		const outbox = tx.objectStore('outbox')
		const indexes = {
			scope: 'scope',
			delivery: ['scope', 'kind'],
			id: ['scope', 'id'],
			client: ['scope', 'clientKey'],
			dependency: ['scope', 'dependsOn'],
		}
		for (const [name, keyPath] of Object.entries(indexes)) {
			const index = outbox.index(name)
			if (
				JSON.stringify(index.keyPath) !== JSON.stringify(keyPath) ||
				index.unique !== (name === 'id') ||
				index.multiEntry
			)
				throw new SyncError('Sync outbox index is incompatible: ' + name)
		}
	}
	function openDatabase() {
		return new Promise<IDBDatabase>((resolve, reject) => {
			let settled = false
			let request = factory.open(name, 3)
			let currentVersion = false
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
			function installHandlers() {
				request.onupgradeneeded = () => {
					if (settled) {
						request.transaction?.abort()
						return
					}
					if (!request.result.objectStoreNames.contains('scopes'))
						request.result.createObjectStore('scopes')
					request.transaction!.objectStore('scopes').put(storageProtocol, ['storage-protocol'])
					if (request.result.objectStoreNames.contains('outbox')) {
						// Keep queued records in place, but make rc readers fail schema validation on retry.
						const rows = request.transaction!.objectStore('outbox')
						if (rows.indexNames.contains('head')) rows.deleteIndex('head')
						if (!rows.indexNames.contains('delivery'))
							rows.createIndex('delivery', ['scope', 'kind'])
						return
					}
					const rows = request.result.createObjectStore('outbox')
					rows.createIndex('scope', 'scope')
					rows.createIndex('delivery', ['scope', 'kind'])
					rows.createIndex('id', ['scope', 'id'], { unique: true })
					rows.createIndex('client', ['scope', 'clientKey'])
					rows.createIndex('dependency', ['scope', 'dependsOn'])
				}
				request.onblocked = () =>
					fail(
						new PersistenceUnavailableError(
							'blocked',
							'IndexedDB upgrade is blocked by another connection',
						),
					)
				request.onerror = () => {
					if (!settled && !currentVersion && request.error?.name === 'VersionError') {
						// Acquire the current version without downgrading; keep the original deadline.
						currentVersion = true
						try {
							request = factory.open(name)
							installHandlers()
						} catch (cause) {
							fail(
								new PersistenceUnavailableError('unavailable', 'IndexedDB could not open', {
									cause,
								}),
							)
						}
						return
					}
					fail(
						new PersistenceUnavailableError('unavailable', 'IndexedDB could not open', {
							cause: request.error,
						}),
					)
				}
				request.onsuccess = () => {
					if (settled) {
						request.result.close()
						return
					}
					if (request.result.objectStoreNames.length === 0) {
						const version = request.result.version
						request.result.close()
						request = factory.open(name, version + 1)
						installHandlers()
						return
					}
					try {
						validateSchema(request.result)
					} catch (cause) {
						request.result.close()
						fail(
							new PersistenceUnavailableError(
								'unsupported',
								'IndexedDB schema is incompatible with sync persistence',
								{ cause },
							),
						)
						return
					}
					const connection = request.result
					const check = connection
						.transaction('scopes')
						.objectStore('scopes')
						.get(['storage-protocol'])
					check.onsuccess = () => {
						try {
							assertStorageProtocol(check.result)
							if (settled) {
								connection.close()
								return
							}
							settled = true
							clearTimeout(timer)
							resolve(connection)
						} catch (error) {
							connection.close()
							fail(error instanceof Error ? error : new Error(String(error)))
						}
					}
					check.onerror = () => {
						connection.close()
						fail(new PersistenceUnavailableError('unavailable', 'Storage protocol read failed'))
					}
				}
			}
			installHandlers()
		}).catch((cause) => {
			if (cause instanceof PersistenceUnavailableError) throw cause
			throw new PersistenceUnavailableError('unavailable', 'IndexedDB could not open', { cause })
		})
	}
	let database = await openDatabase()
	function watch(connection: IDBDatabase) {
		connection.onversionchange = () => {
			if (database === connection && !closed) {
				terminal ??= new PersistenceUnavailableError(
					'versionchange',
					'IndexedDB changed or was deleted',
				)
				notifyReplacement()
			}
			connection.close()
		}
		connection.onclose = () => {
			if (database === connection && !closed) {
				terminal ??= new PersistenceUnavailableError(
					'deleted',
					'IndexedDB connection was closed by the browser',
				)
				notifyReplacement()
			}
		}
	}
	watch(database)
	function checkProtocol(tx: IDBTransaction, apply: () => void, fail: (cause: Error) => void) {
		const check = tx.objectStore('scopes').get(['storage-protocol'])
		check.onsuccess = () => {
			try {
				assertStorageProtocol(check.result)
				apply()
			} catch (cause) {
				fail(
					cause instanceof Error
						? cause
						: new SyncError('Storage protocol check failed', { cause }),
				)
				tx.abort()
			}
		}
	}
	async function reopen() {
		if (closed) throw terminal
		if (reopening) return reopening
		if (!terminal) return
		database.close()
		reopening = (async () => {
			const connection = await openDatabase()
			if (closed) {
				connection.close()
				throw terminal
			}
			connectionGeneration++
			database = connection
			watch(connection)
			terminal = undefined
		})()
		try {
			await reopening
		} finally {
			reopening = undefined
		}
	}
	async function run<T>(
		scope: IDBValidKey,
		change: (state: SnapshotState & { opened?: string[]; epoch?: number }) => T,
		bound?: { scope: string; epoch: number; generation: number },
	): Promise<T> {
		if (terminal) await recoverConnection()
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
			const apply = () => {
				const read = store.get(scope)
				read.onsuccess = () => {
					if (settled) return
					try {
						// SAFETY: this database's private store is written only with SnapshotState envelopes.
						const state =
							(read.result as
								| (SnapshotState & { opened?: string[]; epoch?: number })
								| undefined) ?? emptySnapshotState()
						const before = JSON.stringify(state)
						result = change(state)
						if (JSON.stringify(state) !== before) store.put(state, scope)
					} catch (cause) {
						failure =
							cause instanceof Error ? cause : new SyncError('IndexedDB callback failed', { cause })
						tx.abort()
					}
				}
			}
			checkProtocol(
				tx,
				() => {
					if (bound) {
						const epoch = store.get(['scope-epoch', bound.scope])
						epoch.onsuccess = () => {
							if (
								connectionGeneration !== bound.generation ||
								scope !== bound.scope ||
								(epoch.result?.epoch ?? 0) !== bound.epoch
							) {
								failure = new ScopeRetiredError(connectionGeneration !== bound.generation)
								tx.abort()
							} else apply()
						}
					} else apply()
				},
				(cause) => {
					failure = cause
				},
			)
		})
	}
	const driver = transactionalPersistence({ run })
	async function recoverConnection() {
		// A fresh call may acquire a new connection; a failed transaction is never replayed.
		if (terminal?.reason === 'versionchange' || terminal?.reason === 'deleted') await reopen()
		if (terminal) throw terminal
	}
	async function outbox<T>(
		scope: string,
		change: (state: SyncOutboxState) => T,
		select?: OutboxSelection,
		transition?: ScopeTransitionOperation,
		bound?: { scope: string; epoch: number; generation: number },
	): Promise<T> {
		if (terminal) await recoverConnection()
		return new Promise<T>((resolve, reject) => {
			let tx: IDBTransaction
			try {
				tx = database.transaction(['scopes', 'outbox'], 'readwrite', { durability: 'strict' })
			} catch (error) {
				reject(error)
				return
			}
			let settled = false,
				result: T,
				failure: unknown
			const timer = setTimeout(() => {
				if (settled) return
				settled = true
				const error = new PersistenceUnavailableError(
					'timeout',
					'IndexedDB outbox transaction deadline exceeded',
				)
				try {
					tx.abort()
				} catch {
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
				if (!settled) {
					settled = true
					reject(
						failure ??
							new PersistenceUnavailableError(
								tx.error?.name === 'QuotaExceededError' ? 'quota' : 'unavailable',
								'IndexedDB outbox transaction failed',
								{ cause: tx.error },
							),
					)
				}
			}
			tx.onerror = () => {}

			const store = tx.objectStore('scopes'),
				rows = tx.objectStore('outbox')
			const request = <V>(r: IDBRequest<V>) =>
				new Promise<V>((yes, no) => {
					r.onsuccess = () => yes(r.result)
					r.onerror = () => no(r.error)
				})
			void (async () => {
				await new Promise<void>((resolve, reject) => checkProtocol(tx, resolve, reject))
				if (bound) {
					const state = await request(store.get(['scope-epoch', bound.scope]))
					if (
						connectionGeneration !== bound.generation ||
						scope !== bound.scope ||
						(state?.epoch ?? 0) !== bound.epoch
					)
						throw new ScopeRetiredError(connectionGeneration !== bound.generation)
				}
				const meta: OutboxMeta =
					(await request(store.get([scope, 'outbox-meta']))) ?? emptyOutboxMeta()
				if (transition) {
					const epochKey = ['scope-epoch', scope]
					const epochState = (await request(store.get(epochKey))) ?? { epoch: 0 }
					const epoch = epochState.epoch ?? 0
					if (transition.expectedEpoch !== undefined && epoch !== transition.expectedEpoch) return
					const state: SnapshotState = (await request(store.get(scope))) ?? emptySnapshotState()
					const plan = planScopeTransition(
						epoch,
						transition.kind,
						state.markers.some((m) => m.key === null),
						meta,
					)
					if (plan.purge) {
						state.rows = []
						state.markers = state.markers.filter((m) => m.key !== null)
						if (transition.kind === 'retire')
							state.markers.push({ key: null, generation: crypto.randomUUID() })
						store.put(state, scope)
						for (const key of await request(rows.index('scope').getAllKeys(scope))) rows.delete(key)
						store.put(meta, [scope, 'outbox-meta'])
					}
					epochState.epoch = plan.epoch
					store.put(epochState, epochKey)
					transition.result = { epoch: plan.epoch, retirementEpoch: plan.retirementEpoch }
					return
				}
				const records = new Map<string, OutboxRecord>()
				const add = (row: OutboxRecord | undefined) => {
					if (row) records.set(row.value.id, row)
				}
				if (!select) {
					for (const row of await request(rows.index('scope').getAll(scope))) add(row)
				} else {
					if (select.failed)
						for (const row of await request(rows.index('delivery').getAll([scope, 'failed'])))
							add(row)
					if (select.outcomes)
						for (const row of await request(rows.index('delivery').getAll([scope, 'confirming'])))
							add(row)
					if (select.head) {
						const cursor = await request(rows.index('delivery').openCursor([scope, 'pending']))
						if (cursor) add(cursor.value)
					}
					for (const id of select.ids ?? []) add(await request(rows.index('id').get([scope, id])))
					for (const clientKey of select.clientKeys ?? [])
						add(await request(rows.index('client').get([scope, clientKey])))
					if (select.dependsOn !== undefined)
						for (const row of await request(
							rows.index('dependency').getAll([scope, select.dependsOn]),
						))
							add(row)
				}
				const before = [...records.values()],
					plan = planOutbox(meta, before, change)
				const old = new Map(before.map((r) => [r.value.id, r]))
				for (const id of plan.removed) {
					const r = old.get(id)
					if (r) rows.delete([scope, r.sequence])
				}
				for (const r of plan.writes)
					rows.put(
						{
							...r,
							scope,
							id: r.value.id,
							clientKey: 'clientKey' in r.value ? r.value.clientKey : undefined,
							dependsOn: 'dependsOn' in r.value ? r.value.dependsOn : undefined,
						},
						[scope, r.sequence],
					)
				store.put(plan.meta, [scope, 'outbox-meta'])
				result = plan.result
			})().catch((error) => {
				failure = error
				try {
					tx.abort()
				} catch {
					if (!settled) {
						settled = true
						clearTimeout(timer)
						reject(error)
					}
				}
			})
		})
	}

	const eraseIncompatibleStorage = async () => {
		function finish(result: typeof storageErased | undefined) {
			if (result) {
				closed = true
				terminal = new PersistenceUnavailableError(
					'deleted',
					'Incompatible sync storage was erased; reopen with a new adapter',
				)
				connectionGeneration++
				notifyReplacement()
				database.close()
			}
			return result
		}
		try {
			return finish(await eraseIndexedDbStorage(options))
		} catch (cause) {
			if (cause instanceof StorageErasurePendingError)
				throw new StorageErasurePendingError(cause.completion.then(finish))
			throw cause
		}
	}
	let localChannel: ReturnType<typeof createBrowserInvalidationChannel> | undefined
	let channel: SyncInvalidationChannel
	try {
		const transport = options.channel ?? (localChannel = createBrowserInvalidationChannel(name))
		channel = {
			publish: (message) => transport.publish(message),
			subscribe(receive) {
				connectionListeners.add(receive)
				const unsubscribe = transport.subscribe(receive)
				return () => {
					connectionListeners.delete(receive)
					unsubscribe()
				}
			},
		}
	} catch (error) {
		database.close()
		throw error
	}
	return {
		...driver,
		eraseIncompatibleStorage,
		withScopeEpoch(scope: string, epoch: number): SyncPersistence {
			boundEpochs.set(scope, Math.max(boundEpochs.get(scope) ?? 0, epoch))
			const bound = { scope, epoch, generation: connectionGeneration }
			return {
				...transactionalPersistence({ run: (target, change) => run(target, change, bound) }),
				eraseIncompatibleStorage,
				outbox: (target, change, select) => outbox(target, change, select, undefined, bound),
				channel,
				async reopen() {
					await reopen()
					if (connectionGeneration !== bound.generation) throw new ScopeRetiredError(true)
				},
				durability: driver.durability,
			}
		},
		scopeRegistry: {
			async transition(scope, kind, expectedEpoch) {
				const operation: ScopeTransitionOperation = { kind, expectedEpoch }
				const work = async () => {
					await outbox(scope, () => {}, undefined, operation)
					return operation.result
				}
				const result =
					kind === 'retire'
						? await eraseOnProtocolMismatch({ eraseIncompatibleStorage }, work)
						: await work()
				return result && 'storageErased' in result ? { epoch: 0, ...result } : result
			},
			epoch: (scope) => run(['scope-epoch', scope], (state) => state.epoch ?? 0),
			advanceEpoch: (scope) =>
				run(['scope-epoch', scope], (state) => (state.epoch = (state.epoch ?? 0) + 1)),
			register: (deployment, scope) =>
				run(['opened-scopes', deployment], (state) => {
					state.opened ??= []
					if (!state.opened.includes(scope)) state.opened.push(scope)
				}),
			list: (deployment) =>
				run(['opened-scopes', deployment], (state) => [...(state.opened ?? [])]),
		},
		outbox,
		channel,
		reopen,
		async close() {
			closed = true
			terminal = new PersistenceUnavailableError('closed', 'IndexedDB driver is closed')
			database.close()
			localChannel?.close()
			connectionListeners.clear()
		},
	}
}

/** Revalidate and erase only inside an exclusive IndexedDB versionchange transaction. */
export async function eraseIndexedDbStorage(options: BrowserPersistenceOptions = {}) {
	const factory = options.indexedDB ?? globalThis.indexedDB
	if (!factory) throw new PersistenceUnavailableError('unsupported', 'IndexedDB is unavailable')
	const name = options.name ?? 'cvx-kit-sync'
	const completion = new Promise<typeof storageErased | undefined>((resolve, reject) => {
		function fail(cause: DOMException | null) {
			reject(
				new PersistenceUnavailableError('unavailable', 'Sync storage erasure failed', { cause }),
			)
		}
		function probe() {
			const request = factory!.open(name)
			let absent = false
			request.onupgradeneeded = () => {
				absent = true
				request.transaction!.abort()
			}
			request.onerror = () => (absent ? resolve(storageErased) : fail(request.error))
			request.onsuccess = () => {
				const version = request.result.version
				request.result.close()
				const upgrade = factory!.open(name, version + 1)
				let compatible = false,
					upgraded = false
				upgrade.onupgradeneeded = () => {
					upgraded = true
					const db = upgrade.result,
						tx = upgrade.transaction!
					function erase() {
						for (const store of Array.from(db.objectStoreNames)) db.deleteObjectStore(store)
					}
					if (!db.objectStoreNames.contains('scopes')) {
						erase()
						return
					}
					const marker = tx.objectStore('scopes').get(['storage-protocol'])
					marker.onsuccess = () => {
						if (marker.result === storageProtocol) {
							compatible = true
							tx.abort()
						} else erase()
					}
				}
				upgrade.onerror = () => {
					if (compatible) resolve(undefined)
					else if (upgrade.error?.name === 'VersionError') probe()
					else fail(upgrade.error)
				}
				upgrade.onsuccess = () => {
					upgrade.result.close()
					if (upgraded) resolve(storageErased)
					else probe()
				}
			}
		}
		probe()
	})
	// A blocked request cannot be cancelled. Its eventual transaction must re-check
	// the marker, even after the host has received the pending notification.
	return new Promise<typeof storageErased | undefined>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new StorageErasurePendingError(completion)),
			options.operationTimeoutMs ?? 5000,
		)
		completion.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(cause) => {
				clearTimeout(timer)
				reject(cause)
			},
		)
	})
}
