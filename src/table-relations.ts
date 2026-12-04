/** Pending registries are associated without reading any table boundaries. */
export const pendingRelations = new WeakMap<object, (() => void)[]>()
let capturing = 0
interface TableOwner {
	readonly tableName: string
}

/** One internal native read: it does not initialize other registries sharing that table. */
export function captureRelations<T>(read: () => T): T {
	capturing++
	try {
		return read()
	} finally {
		capturing--
	}
}

export function initializeTableRelations(table: TableOwner): void {
	// Copied: a registry that finishes removes its own entry.
	if (!capturing) for (const initialize of [...(pendingRelations.get(table) ?? [])]) initialize()
}
