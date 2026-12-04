/** Local TanStack DB collections synchronized by ordinary Convex functions. Import only in clients. */
export { checkPersistence } from './sync/persistence'
export { createWriteTrace } from './sync/write-trace'
export type { WriteTrace, WriteTraceSnapshot } from './sync/write-trace'
export type { SyncRetention } from './sync/retention'
export type {
	SyncPersistence,
	SnapshotEntry,
	RetentionPolicy,
	RestorePolicy,
	Admission,
	MarkerVersion,
	PersistenceCleanup,
	StorageErasureResult,
} from './sync/persistence'
export { createMemoryInvalidationChannel } from './sync/channel'
export type { SyncInvalidation, SyncInvalidationChannel } from './sync/channel'

/** Driver helper: the durable refusal marker covering a snapshot storage key. */
export { refusalForStorage as snapshotRefusalIdentity } from './sync/refusal'

export { checkPersistenceReport } from './sync/self-check'
export type { PersistenceCheckReport } from './sync/self-check'
export { kitCollection, createKit } from './sync/lazy'
export { memoryAdapter } from './sync/persistence'
export type {
	KitClient,
	KitState,
	KitUtils,
	KitOptions,
	KitCollectionOptions,
	KitCollection,
} from './sync/collection'

export type { KitEditor, KitMutationOptions } from './sync/collection'
export { WritesPurgedError, WriteOutcomeUnknownError } from './sync/receipt'
export type { DeliveryReply, KitWriteState, UncertainWrite } from './sync/delivery'

export type { SyncQueuedWrite, SyncFailedWrite, SyncOutboxState } from './sync/outbox-state'

export { lastKnownScope } from './sync/last-scope'
export { openedScopeRegistry, ScopeRetiredError } from './sync/opened-scopes'
export type { ScopeCleanupResult } from './sync/opened-scopes'
export type { ScopeRegistryPersistence } from './sync/persistence'
