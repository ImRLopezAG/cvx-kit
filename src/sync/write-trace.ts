import type { SyncPersistence } from './persistence'

export type WriteTraceSnapshot = Readonly<{
	id: string
	/** Opaque identity of the original client object, never the object or its credentials. */
	clientId: number
	scope: string
	callerStatus: 'pending'
	issuedAt: number
	elapsedMs: number
	durableStatus: 'queued' | 'sent' | 'settled' | 'failed' | 'missing' | 'unavailable'
	socketGenerationAtIssue?: number
	/** Latest observed SDK connectionCount, read on dump; no background subscription. */
	socketGeneration?: number
	attempts: readonly Readonly<{
		sender: string
		attempt: string
		issuedAt: number
		elapsedMs: number
		native: NativeTrace
	}>[]
}>
type NativeTrace = Readonly<{
	support: 'supported' | 'unsupported'
	requestId?: number
	status?: 'NotSent' | 'Requested' | 'Completed' | 'missing' | 'unavailable'
}>

type TraceRow = {
	id: string
	client: object
	clientId: number
	scope: string
	issuedAt: number
	socketGenerationAtIssue?: number
	storage?: SyncPersistence
	storageOwner: SyncPersistence
	attempts: {
		sender: string
		attempt: string
		issuedAt: number
		read(): NativeTrace
	}[]
}

/** Explicit, in-memory metadata diagnostics. Nothing is logged, persisted, polled or subscribed.
 * Attach to KitOptions.writes.trace before issuing callers. clear() forgets current callers.
 */
export function createWriteTrace() {
	const rows = new Map<string, TraceRow>()
	const clients = new WeakMap<object, number>()
	let nextClient = 0
	return {
		async dump(): Promise<readonly WriteTraceSnapshot[]> {
			return Promise.all(
				[...rows.values()].map(async (row): Promise<WriteTraceSnapshot> => {
					let durableStatus: WriteTraceSnapshot['durableStatus'] = 'unavailable'
					try {
						const status = await row.storage?.outbox?.(
							row.scope,
							(state) => {
								const entry = state.entries.find((entry) => entry.id === row.id)
								if (entry?.settled) return 'settled' as const
								if (entry)
									return 'delivery' in entry && entry.delivery === 'sent'
										? ('sent' as const)
										: ('queued' as const)
								const failed = state.failed.find((entry) => entry.id === row.id)
								return failed?.settled
									? ('settled' as const)
									: failed
										? ('failed' as const)
										: ('missing' as const)
							},
							{ ids: [row.id] },
						)
						durableStatus = status ?? 'unavailable'
					} catch {
						/* Diagnostics must not run recovery or expose driver errors/payloads. */
					}
					const now = Date.now()
					return {
						id: row.id,
						clientId: row.clientId,
						scope: row.scope,
						callerStatus: 'pending',
						issuedAt: row.issuedAt,
						elapsedMs: Math.max(0, now - row.issuedAt),
						durableStatus,
						socketGenerationAtIssue: row.socketGenerationAtIssue,
						socketGeneration: socketGeneration(row.client),
						attempts: row.attempts.map((attempt) => ({
							sender: attempt.sender,
							attempt: attempt.attempt,
							issuedAt: attempt.issuedAt,
							elapsedMs: Math.max(0, now - attempt.issuedAt),
							native: attempt.read(),
						})),
					}
				}),
			)
		},
		clear() {
			rows.clear()
		},
		/** @internal Delivery hook; only IDs and identities are retained. */
		track(
			id: string,
			scope: string,
			// oxlint-disable-next-line anti-slop/no-object-parameters -- Raw client identity is opaque; SDK fields are inspected only at the guarded boundary below.
			client: object,
			storageOwner: SyncPersistence,
			storage: SyncPersistence | undefined,
			caller: Promise<unknown>,
		) {
			let clientId = clients.get(client)
			if (clientId === undefined) clients.set(client, (clientId = ++nextClient))
			const row: TraceRow = {
				id,
				scope,
				client,
				clientId,
				storageOwner,
				storage,
				issuedAt: Date.now(),
				socketGenerationAtIssue: socketGeneration(client),
				attempts: [],
			}
			rows.set(id, row)
			// Do not capture the row/client/storage in settlement callbacks.
			const remove = () => {
				rows.delete(id)
			}
			void caller.then(remove, remove)
		},
		/** @internal Bind the actual adapter without initiating deferred session recovery. */
		bindStorage(owner: SyncPersistence, storage: SyncPersistence) {
			for (const row of rows.values()) if (row.storageOwner === owner) row.storage = storage
		},
		/** @internal Synchronous bracket around the exact native handoff. */
		invoke<T>(id: string, sender: string, attempt: string, name: string, execute: () => T): T {
			const row = rows.get(id)
			if (!row) return execute()
			const before = captureNative(row.client)
			const issuedAt = Date.now()
			try {
				return execute()
			} finally {
				row.attempts.push({
					sender,
					attempt,
					issuedAt,
					read: nativeReader(row.client, before, name),
				})
			}
		},
	}
}
export type WriteTrace = ReturnType<typeof createWriteTrace>

// Private SDK shapes are deliberately isolated here and never used for recovery.
/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- This optional diagnostic boundary accepts raw SDK identities and guards private fields that have no public SDK type contract. */
function object(value: unknown): Record<string, unknown> | undefined {
	if (value === null || typeof value !== 'object') return
	// SAFETY: the object guard permits guarded property reads; every consumed field is checked separately.
	return value as Record<string, unknown>
}
function nativeState(client: object) {
	try {
		const raw = object(client)!
		const base = object('sync' in raw ? raw.sync : raw.client)
		const next = base?.nextRequestId
		const requests = object(base?.requestManager)?.inflightRequests
		if (
			typeof next === 'number' &&
			Number.isSafeInteger(next) &&
			next >= 0 &&
			requests instanceof Map
		)
			// SAFETY: requests is a Map; only the validated numeric request ID is read and its unknown value is guarded separately.
			return { base, next, requests: requests as Map<number, unknown> }
	} catch {
		/* Unsupported getters/SDKs are diagnostic absence. */
	}
}
function socketGeneration(client: object): number | undefined {
	try {
		const read = object(client)?.connectionState
		if (typeof read !== 'function') return
		const count = object(read.call(client))?.connectionCount
		if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return count
	} catch {
		/* A closed or custom client need not expose connection metadata. */
	}
}

function captureNative(client: object) {
	try {
		const state = nativeState(client)
		if (state && !state.requests.has(state.next)) return state
	} catch {
		/* A custom request map cannot affect the caller. */
	}
}
function nativeReader(
	client: object,
	before: ReturnType<typeof captureNative>,
	name: string,
): () => NativeTrace {
	try {
		const after = nativeState(client)
		const request = object(before?.requests.get(before.next))
		const message = object(request?.message)
		// Exactly one synchronous request, same manager, exact ID and function path.
		// Reentrant/deferred transports have no proven correlation.
		if (
			before &&
			after &&
			before.base === after.base &&
			before.requests === after.requests &&
			after.next === before.next + 1 &&
			request &&
			message?.type === 'Mutation' &&
			message.requestId === before.next &&
			message.udfPath === name
		) {
			const identity = new WeakRef(request)
			return () => {
				try {
					const current = nativeState(client)
					if (current && current.base === before.base && current.requests === before.requests) {
						const currentRequest = current.requests.get(before.next)
						if (currentRequest === undefined)
							return { support: 'supported', requestId: before.next, status: 'missing' }
						const status = object(object(currentRequest)?.status)?.status
						if (
							currentRequest === identity.deref() &&
							(status === 'NotSent' || status === 'Requested' || status === 'Completed')
						)
							return { support: 'supported', requestId: before.next, status }
					}
				} catch {
					/* A changed SDK shape is not recovery evidence. */
				}
				return { support: 'supported', requestId: before.next, status: 'unavailable' }
			}
		}
	} catch {
		/* Capture must never replace native results or exceptions. */
	}
	return () => ({ support: 'unsupported' })
}
