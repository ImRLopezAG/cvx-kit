/** Experimental local-first reads. Import this entry only in clients. */
export { createMemoryPersistence, checkPersistence } from './sync/persistence'
export type { SyncRetention } from './sync/retention'
export type {
	SyncPersistence,
	SnapshotEntry,
	RetentionPolicy,
	RestorePolicy,
	Admission,
} from './sync/persistence'
export { createSync } from './sync/client'
export type { SyncOptions, SyncState, SyncUtils } from './sync/client'

export type { GridFrame, GridView } from './sync/grid'

export { createMemoryInvalidationChannel } from './sync/channel'
export type { SyncInvalidation, SyncInvalidationChannel } from './sync/channel'

export { unsafeTrustGeneratedSyncManifest } from './sync/manifest'
export type {
	SyncManifest,
	GeneratedSyncManifest,
	CoverageDefinition,
	SyncPreview,
} from './sync/manifest'
