import { emptyOutbox, type SyncOutboxState } from './outbox-state'
import {
	admission,
	type MarkerVersion,
	type SnapshotEntry,
	type SyncPersistence,
} from './persistence'
import { refusalForStorage } from './refusal'

export type SnapshotState = {
	rows: (SnapshotEntry & { snapshot: string })[]
	markers: MarkerVersion[]
	outbox?: SyncOutboxState
	now: number | null
}
export function emptySnapshotState(): SnapshotState {
	return { rows: [], markers: [], now: null }
}
/** Backends commit the callback's entire state change as one transaction. */
export interface SnapshotTransactions {
	run<T>(scope: string, change: (state: SnapshotState) => T): Promise<T>
}
/** Shared admission and ownership logic for transactional platform stores. */
export function transactionalPersistence(backend: SnapshotTransactions): SyncPersistence {
	function clock(state: SnapshotState, now: number) {
		state.now = Math.max(now, state.now ?? now)
		return state.now
	}
	const marked = (state: SnapshotState, key: string) => {
		const refusal = refusalForStorage(key)
		return state.markers.some((m) => m.key === null || m.key === key || m.key === refusal)
	}
	return {
		durability: 'persistent',
		outbox: (scope, change) =>
			backend.run(scope, (state) => {
				const next = structuredClone(state.outbox ?? emptyOutbox())
				const result = structuredClone(change(next))
				state.outbox = structuredClone(next)
				return result
			}),
		read: (scope, key, policy) =>
			backend.run(scope, (state) => {
				const index = state.rows.findIndex((e) => e.key === key)
				const entry = state.rows[index]
				const refusal = refusalForStorage(key)
				if (state.markers.some((m) => m.key === refusal)) return
				if (!entry) return
				if (policy) {
					const now = clock(state, policy.now)
					if (marked(state, key)) return
					if (now - entry.usedAt >= policy.ttlMs) {
						state.rows.splice(index, 1)
						return
					}
					entry.usedAt = now
				}
				return entry.snapshot
			}),
		write: (scope, key, snapshot, policy) =>
			backend.run(scope, (state) => {
				if (marked(state, key)) return { admitted: false, evicted: [] }
				if (policy) policy = { ...policy, now: clock(state, policy.now) }
				const bytes = new TextEncoder().encode(snapshot).byteLength
				const plan = admission(state.rows, key, bytes, policy)
				state.rows = state.rows.filter(
					(e) => !plan.evicted.includes(e.key) && (!plan.admitted || e.key !== key),
				)
				if (plan.admitted)
					state.rows.push({ key, snapshot, bytes, usedAt: policy?.now ?? Date.now() })
				return plan
			}),
		remove: (scope, key) =>
			backend.run(scope, (s) => {
				s.rows = s.rows.filter((e) => e.key !== key)
			}),
		purge: (scope) =>
			backend.run(scope, (s) => {
				s.rows = []
			}),
		entries: (scope) =>
			backend.run(scope, (s) => s.rows.map(({ key, bytes, usedAt }) => ({ key, bytes, usedAt }))),
		mark: (scope, ...keys) =>
			backend.run(scope, (s) => {
				const receipt = Array.from(new Set(keys), (key) => ({
					key,
					generation: crypto.randomUUID(),
				}))
				s.markers = s.markers.filter((m) => !keys.includes(m.key)).concat(receipt)
				return receipt
			}),
		pending: (scope) => backend.run(scope, (s) => s.markers.map((m) => m.key)),
		markerVersions: (scope) => backend.run(scope, (s) => s.markers.map((m) => ({ ...m }))),
		unmark: (scope, key, expected) =>
			backend.run(scope, (s) => {
				if (
					expected !== undefined &&
					(s.markers.find((m) => m.key === key)?.generation ?? null) !== expected
				)
					return
				s.markers = s.markers.filter((m) => m.key !== key)
			}),
	}
}
