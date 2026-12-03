/** Convex-encoded native outcome, retained briefly for the originating caller. */
export type SyncWriteOutcome = {
	at: number
	/** False once configured diagnostic retention has removed the original arguments. */
	diagnostic?: false
	result?: string
	error?: { code: string; message: string; data?: string }
	unknown?: boolean
}
export type SyncQueuedWrite = {
	issuedBy?: string
	settled?: SyncWriteOutcome
	id: string
	name: string
	args: string
	/** Original wire args, retained when a dependency is rewritten. */
	originalArgs?: string
	fingerprint: string
	createdAt: number
	clientKey?: string
	dependsOn?: string
	owner?: string
	leaseUntil?: number
	/** Persist the wire result before removing the entry, so refresh never sends the mutation again. */
	result?: string
}
export type SyncFailedWrite = {
	issuedBy?: string
	settled?: SyncWriteOutcome
	/** Native attempt that produced this terminal rejection, when supplied by the engine. */
	sentBy?: string
	sentAttempt?: string
	id: string
	name: string
	args: string
	message: string
	createdAt: number
	/** Terminal rejection time. Legacy failures expire from createdAt. */
	failedAt?: number
}
export type SyncOutboxState = {
	entries: SyncQueuedWrite[]
	failed: SyncFailedWrite[]
	held: boolean
	/** Untagged holds migrate to legacy and require explicit resume; only query holds auto-clear. */
	holdCause?: 'legacy' | 'query' | 'mutation' | 'manual' | 'retired'
	/** Persistent device/scope sequence allocation for the optional server ledger. */
	engine?: { clientId: string; next: number }
	/** Incremental accounting across all scope records, including unselected records. */
	count?: number
	bytes?: number
}
export function emptyOutbox(): SyncOutboxState {
	return { entries: [], failed: [], held: false }
}
