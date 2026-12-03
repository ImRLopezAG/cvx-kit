import { SyncError } from './errors'
import { ownedMarkers } from './ownership'
import { isRefusalMarker, refusalForStorage } from './refusal'
import type { RetentionPolicy, SyncPersistence } from './persistence'

export type SyncRetention = Omit<RetentionPolicy, 'now'>
export const defaultRetention: SyncRetention = {
	maxEntries: 128,
	maxBytes: 16 * 1024 * 1024,
	maxEntryBytes: 1024 * 1024,
	ttlMs: 7 * 24 * 60 * 60 * 1000,
}

/** One scope's recovery gate. Drivers serialize atomic admission across sessions. */
export function retainedStore(
	driver: SyncPersistence,
	scope: string,
	retention: Partial<SyncRetention>,
	now: () => number,
	notify: (key: string | null, kind?: 'invalidate' | 'evict') => void,
) {
	// Plain-cycle receipts are deliberately not adopted by a new session. If an
	// originating session disappears while refused, historical caching stays fenced.
	const cyclePrefix = (key: string) => 'plain-refusal:' + JSON.stringify(key) + ':'
	const cycles = new Map<string, string>()
	const cycleMarkings = new Map<string, Promise<void>>()
	let cycleSequence = 0
	const policy = { ...defaultRetention, ...retention }
	for (const [name, value] of Object.entries(policy)) {
		if (!Number.isSafeInteger(value) || value < 0)
			throw new SyncError(name + ' must be a nonnegative safe integer')
	}
	const markers = ownedMarkers(driver, scope)
	const pending = new Set<string | null>()
	const refusals = new Set<string>()
	const unrecorded = new Set<string | null>()
	function mark(keys: (string | null)[], publish = true) {
		for (const key of keys) {
			pending.add(key)
			unrecorded.add(key)
			if (isRefusalMarker(key)) refusals.add(key)
			if (publish) notify(key)
		}
		const marking = (async () => {
			await markers.mark(...keys)
			for (const key of keys) unrecorded.delete(key)
		})()
		void marking.catch(() => {})
		return marking
	}
	async function eraseMany(keys: (string | null)[], publish = true, recovered = false) {
		if (!recovered) await mark(keys, publish)
		else {
			const missing = keys.filter((key) => unrecorded.has(key))
			if (missing.length) await mark(missing, false)
		}
		for (const key of keys) {
			if (key === null) {
				await driver.purge(scope)
				cycles.clear()
				// Keep the scope marker until every covered invalidation is acknowledged.
				for (const covered of new Set([...pending, ...(await markers.pending())])) {
					if (covered === null) continue
					await markers.unmark(covered)
					pending.delete(covered)
					refusals.delete(covered)
				}
			} else await driver.remove(scope, key)
			await markers.unmark(key)
			pending.delete(key)
		}
	}
	const erase = (key: string | null, publish = true) => eraseMany([key], publish)
	async function finishRefusal(key: string, marking?: Promise<void>) {
		// Recovery keeps its observed receipt; only an unrecorded local intent may mark.
		await (marking ?? (unrecorded.has(key) ? mark([key], false) : undefined))
		const keys = (await driver.entries(scope))
			.filter((entry) => refusalForStorage(entry.key) === key)
			.map((entry) => entry.key)
		await eraseMany(keys, false)
		refusals.delete(key)
	}
	async function recover() {
		for (const key of await markers.pending()) {
			pending.add(key)
			if (isRefusalMarker(key)) refusals.add(key)
		}
		// Purge supersedes individual invalidations, but each marker needs acknowledgement.
		if (pending.has(null)) await eraseMany([null], true, true)
		// Retry must persist the origin receipt too. Otherwise another client's
		// success could release the shared refusal after only its identity was saved.
		for (const [key, cycle] of cycles) {
			const writing = cycleMarkings.get(cycle)
			if (writing) await writing
			if (unrecorded.has(cycle)) await mark([key, cycle], false)
		}
		for (const key of new Set(refusals)) await finishRefusal(key)
		for (const key of pending)
			if (!key?.startsWith('plain-refusal:') && !isRefusalMarker(key)) {
				if (key !== null) notify(key, 'evict')
				await eraseMany([key], false, true)
			}
	}
	let ready = recover()
	void ready.catch(() => {})
	return {
		async read(key: string) {
			await ready
			if (pending.has(null) || pending.has(key) || pending.has(refusalForStorage(key)!)) return
			const snapshot = await driver.read(scope, key, { now: now(), ttlMs: policy.ttlMs })
			return snapshot
		},
		async write(key: string, snapshot: string) {
			await ready
			if (pending.has(null) || pending.has(key) || pending.has(refusalForStorage(key)!))
				return false
			const result = await driver.write(scope, key, snapshot, { ...policy, now: now() })
			for (const victim of result?.evicted ?? []) notify(victim, 'evict')
			return result?.admitted === false
				? new SyncError('Snapshot exceeds the retention budget')
				: undefined
		},
		mark,
		markPlain(key: string, origin: string) {
			const existing = cycles.get(key)
			const writing = existing ? cycleMarkings.get(existing) : undefined
			if (writing) return writing
			if (existing && !unrecorded.has(existing)) return Promise.resolve()
			const cycle = existing ?? cyclePrefix(key) + origin + ':' + ++cycleSequence
			cycles.set(key, cycle)
			const marking = mark([key, cycle], false)
			cycleMarkings.set(cycle, marking)
			const clear = () => cycleMarkings.delete(cycle)
			void marking.then(clear, clear)
			return marking
		},
		finishRefusal,
		async prepareGrant(key: string) {
			if (refusals.has(key)) await finishRefusal(key)
		},
		needsGrant: (key: string) => pending.has(key),
		grantAcknowledgement(key: string) {
			const acknowledge = markers.acknowledgement(key)
			const cycle = cycles.get(key)
			const releaseCycle = cycle ? markers.acknowledgement(cycle) : undefined
			return async () => {
				// Detach before any await: a later refusal belongs to a new cycle,
				// whose receipt this older answer cannot acknowledge.
				if (cycle && cycles.get(key) === cycle) cycles.delete(key)
				if (releaseCycle) {
					await releaseCycle()
					pending.delete(cycle!)
				}
				// A peer's success grants its live answer, not the failing origin's
				// historical cache. Repeated failures never replace this receipt.
				if ((await driver.pending(scope)).some((marker) => marker?.startsWith(cyclePrefix(key))))
					return false
				await acknowledge()
				// Conditional unmark may intentionally leave a newer or previously unobserved marker.
				if ((await driver.markerVersions(scope)).some((marker) => marker.key === key))
					pending.add(key)
				else pending.delete(key)
				return true
			}
		},
		removeMany: eraseMany,
		remove: (key: string, publish = true) => erase(key, publish),
		purge: (publish = true) => erase(null, publish),
		async retry() {
			ready = recover()
			void ready.catch(() => {})
			await ready
		},
		flush: () => ready,
	}
}
