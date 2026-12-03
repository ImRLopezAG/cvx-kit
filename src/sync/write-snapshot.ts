import type { KitWriteState } from './delivery'

export const writeSnapshotKey = (value: KitWriteState) =>
	JSON.stringify([
		value.online,
		value.canDeliver,
		value.pauseReason,
		value.storageUnavailable,
		value.held,
		value.holdCause,
		value.pendingCount,
		value.pending,
		value.failed,
		value.predictionErrors,
	])
