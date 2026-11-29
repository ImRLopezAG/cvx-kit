/** Experimental local-first reads. Import this entry only in clients. */
export { createMemoryPersistence, checkPersistence } from './sync/persistence'
export type { SyncPersistence } from './sync/persistence'
export { createSync } from './sync/client'
export type { SyncOptions, SyncManifest, SyncState, SyncUtils } from './sync/client'

export type { GridFrame, GridView } from './sync/grid'
