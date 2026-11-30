/** Experimental local-first reads and online optimistic writes. Import only in clients. */
export { createMemoryPersistence, checkPersistence } from './sync/persistence'
export type { SyncRetention } from './sync/retention'
export type {
	SyncPersistence,
	SnapshotEntry,
	RetentionPolicy,
	RestorePolicy,
	Admission,
	MarkerVersion,
	PersistenceCleanup,
} from './sync/persistence'
export { createSync } from './sync/client'
export type {
	SyncOptions,
	SyncState,
	SyncUtils,
	SyncPageFrame,
	SyncPendingRow,
	SyncReadRow,
} from './sync/client'

export type { GridFrame, GridView } from './sync/grid'

export { createMemoryInvalidationChannel } from './sync/channel'
export type { SyncInvalidation, SyncInvalidationChannel } from './sync/channel'

export type {
	SyncManifest,
	GeneratedSyncManifest,
	CoverageDefinition,
} from './querying/shared/coverage'

/** Driver helper: the durable refusal marker covering a snapshot storage key. */
export { refusalForStorage as snapshotRefusalIdentity } from './sync/refusal'

export { checkPersistenceReport } from './sync/self-check'
export type { PersistenceCheckReport } from './sync/self-check'
export type { SyncMutationOptions, SyncOptimisticEditor, SyncLocalId } from './sync/optimistic'

export type { SyncQueuedWrite, SyncFailedWrite, SyncOutboxState } from './sync/outbox-state'

export { SyncRetryableWriteError } from './sync/write-queue'
export type { SyncWriteState, SyncWriteQueueOptions } from './sync/write-queue'

export { kitCollection, createKit, memoryAdapter } from './sync/collection'
export type {
	KitClient,
	KitState,
	KitUtils,
	KitOptions,
	KitCollectionOptions,
	KitCollection,
} from './sync/collection'
