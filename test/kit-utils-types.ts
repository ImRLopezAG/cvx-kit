import { useSyncExternalStore } from 'react'
import type { KitUtils } from '../src/sync/collection'

declare const utils: KitUtils
// These closures are passed directly to React and event handlers without binding.
useSyncExternalStore(utils.subscribeState, utils.getState)
useSyncExternalStore(utils.subscribeWrites, utils.getWriteState)
const callbacks = [
	utils.awaitSync,
	utils.refresh,
	utils.retryPersistence,
	utils.purge,
	utils.close,
	utils.flushWrites,
	utils.resumeWrites,
	utils.retryWrite,
	utils.discardWrite,
	utils.getRowKey,
]
void callbacks
