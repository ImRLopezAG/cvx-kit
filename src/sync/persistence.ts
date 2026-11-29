import { refusalForStorage, refusalIdentity } from './refusal'
/** Atomic scope storage. Writes, eviction and metadata changes commit together.
 * Markers survive remove/purge until explicitly acknowledged with unmark.
 * mark must run independently of caller payload queues. Each write rechecks markers
 * atomically at admission/commit, including writes invoked before the marker.
 * Every call must settle; drivers reject on their own host-controlled timeout.
 * The core has no timeout/cancellation protocol: never-settling calls can block lifecycle
 * and recovery indefinitely. Effects must remain ordered (especially mark/unmark), even
 * on timeout; late effects must not overtake later markers. Grouped marks are atomic,
 * and resolved marker writes provide the durability promised by this driver.
 * Callers retain exact-key markers until preceding writes drain and deletion completes.
 * Keys returned by snapshotRefusalIdentity are durable refusal tombstones: read (even
 * without policy) and write must atomically reject every covered storage key. Removing
 * snapshots must retain these tombstones. Only an authoritative grant or scope purge
 * acknowledges them. Session recovery must not acknowledge them as completed deletions.
 */
export interface SyncPersistence {
	read(scope: string, key: string, policy?: RestorePolicy): Promise<string | undefined>
	write(scope: string, key: string, snapshot: string, policy?: RetentionPolicy): Promise<Admission>
	remove(scope: string, key: string): Promise<void>
	purge(scope: string): Promise<void>
	entries(scope: string): Promise<SnapshotEntry[]>
	mark(scope: string, ...keys: (string | null)[]): Promise<void>
	pending(scope: string): Promise<(string | null)[]>
	unmark(scope: string, key: string | null): Promise<void>
}
export type RestorePolicy = { now: number; ttlMs: number }
export type SnapshotEntry = { key: string; bytes: number; usedAt: number }
export type RetentionPolicy = {
	now: number
	maxEntries: number
	maxBytes: number
	maxEntryBytes: number
	ttlMs: number
}
export type Admission = { admitted: boolean; evicted: string[] }

/** Shared admission calculation; drivers apply the entire plan atomically. */
export function admission(
	entries: SnapshotEntry[],
	key: string,
	bytes: number,
	policy?: RetentionPolicy,
): Admission {
	if (!policy) return { admitted: true, evicted: [] }
	const evicted = entries
		.filter((entry) => policy.now - entry.usedAt >= policy.ttlMs)
		.map((entry) => entry.key)
	if (bytes > policy.maxEntryBytes || bytes > policy.maxBytes || policy.maxEntries === 0) {
		if (entries.some((entry) => entry.key === key) && !evicted.includes(key)) evicted.push(key)
		return { admitted: false, evicted }
	}
	const remaining = entries
		.filter((entry) => entry.key !== key && !evicted.includes(entry.key))
		.sort((a, b) => a.usedAt - b.usedAt || a.key.localeCompare(b.key))
	let total = remaining.reduce((sum, entry) => sum + entry.bytes, bytes)
	while (remaining.length + 1 > policy.maxEntries || total > policy.maxBytes) {
		const victim = remaining.shift()!
		total -= victim.bytes
		evicted.push(victim.key)
	}
	return { admitted: true, evicted }
}

/** Memory-only storage. Reuse the instance to restore across sessions. */
export function createMemoryPersistence(): SyncPersistence {
	const scopes = new Map<string, Map<string, SnapshotEntry & { snapshot: string }>>()
	const markers = new Map<string, Set<string | null>>()
	return {
		async read(scope, key, policy) {
			if (markers.get(scope)?.has(refusalForStorage(key)!)) return
			const entry = scopes.get(scope)?.get(key)
			if (entry && policy) {
				if (markers.get(scope)?.has(null) || markers.get(scope)?.has(key)) return
				if (policy.now - entry.usedAt >= policy.ttlMs) {
					const entries = scopes.get(scope)
					entries?.delete(key)
					if (entries?.size === 0) scopes.delete(scope)
					return
				}
				entry.usedAt = policy.now
			}
			return entry?.snapshot
		},
		async write(scope, key, snapshot, policy) {
			if (
				markers.get(scope)?.has(null) ||
				markers.get(scope)?.has(key) ||
				markers.get(scope)?.has(refusalForStorage(key)!)
			)
				return { admitted: false, evicted: [] }
			const entries = new Map(scopes.get(scope))
			const bytes = new TextEncoder().encode(snapshot).byteLength
			const plan = admission([...entries.values()], key, bytes, policy)
			for (const victim of plan.evicted) entries.delete(victim)
			if (plan.admitted)
				entries.set(key, { key, snapshot, bytes, usedAt: policy?.now ?? Date.now() })
			if (entries.size) scopes.set(scope, entries)
			else scopes.delete(scope)
			return plan
		},
		async remove(scope, key) {
			const entries = scopes.get(scope)
			entries?.delete(key)
			if (entries?.size === 0) scopes.delete(scope)
		},
		async purge(scope) {
			scopes.delete(scope)
		},
		async entries(scope) {
			return [...(scopes.get(scope)?.values() ?? [])].map(({ key, bytes, usedAt }) => ({
				key,
				bytes,
				usedAt,
			}))
		},

		async mark(scope, ...keys) {
			let pending = markers.get(scope)
			if (!pending) {
				pending = new Set()
				markers.set(scope, pending)
			}
			for (const key of keys) pending.add(key)
		},
		async pending(scope) {
			return [...(markers.get(scope) ?? [])]
		},
		async unmark(scope, key) {
			const pending = markers.get(scope)
			pending?.delete(key)
			if (pending?.size === 0) markers.delete(scope)
		},
	}
}

/** Run against a disposable store. Throws when a driver violates the contract.
 * Sequential checks cannot impose settlement deadlines on a hung driver or prove
 * crash durability, concurrent effect ordering, or cross-session marker ownership.
 */
export async function checkPersistence(driver: SyncPersistence): Promise<void> {
	const scope = 'cvx-kit/conformance/' + crypto.randomUUID()
	const other = scope + '/other'
	const envelope = '{"page":[],"continueCursor":"","isDone":true,"splitCursor":null}'
	try {
		equal(await driver.read(scope, 'page'), undefined)
		await driver.write(scope, 'page', envelope)
		equal(await driver.read(scope, 'page'), envelope)
		equal(await driver.read(other, 'page'), undefined)
		// Drivers store opaque bytes; resource validation belongs to the sync client.
		await driver.write(scope, 'corrupt', '42')
		equal(await driver.read(scope, 'corrupt'), '42')
		await driver.remove(scope, 'corrupt')
		equal(await driver.read(scope, 'corrupt'), undefined)
		await driver.write(other, 'page', 'other')
		await driver.write(scope, 'page', 'replacement')
		equal(await driver.read(scope, 'page'), 'replacement')
		await driver.remove(scope, 'page')
		equal(await driver.read(scope, 'page'), undefined)
		await driver.write(scope, 'page', envelope)
		await driver.write(scope, 'another', 'second')
		await driver.purge(scope)
		equal(await driver.read(scope, 'page'), undefined)
		equal(await driver.read(scope, 'another'), undefined)
		equal(await driver.read(other, 'page'), 'other')
		const refusal = refusalIdentity(scope, 'example:read', { filter: 'active' })
		const aliases = ['one', 'list', 'page', 'grid-head'].map((kind, i) =>
			JSON.stringify([
				1,
				scope,
				kind,
				'example:read',
				String(i),
				'order',
				'fingerprint',
				JSON.stringify({
					filter: 'active',
					paginationOpts: { cursor: String(i), numItems: i + 1 },
				}),
				true,
			]),
		)
		for (const key of aliases) await driver.write(scope, key, envelope)
		await driver.mark(scope, refusal)
		if (!(await driver.pending(scope)).includes(refusal))
			throw new Error('Persistence refusal marker contract failed')
		for (const key of aliases) {
			equal(await driver.read(scope, key), undefined)
			if ((await driver.write(scope, key, 'stale'))?.admitted)
				throw new Error('Persistence refusal admission contract failed')
			await driver.remove(scope, key)
		}
		if (!(await driver.pending(scope)).includes(refusal))
			throw new Error('Persistence refusal survives deletion contract failed')
		await driver.unmark(scope, refusal)
		await driver.write(scope, aliases[0]!, envelope)
		equal(await driver.read(scope, aliases[0]!), envelope)
		await driver.remove(scope, aliases[0]!)

		const policy = { now: 1, maxEntries: 1, maxBytes: 10, maxEntryBytes: 10, ttlMs: 10 }
		await driver.write(scope, 'old', 'old', policy)
		const admitted = await driver.write(scope, 'new', 'new', { ...policy, now: 2 })
		if (!admitted?.admitted || !admitted.evicted.includes('old'))
			throw new Error('Persistence admission contract failed')
		equal(await driver.read(scope, 'old'), undefined)
		if ((await driver.entries(scope)).length !== 1)
			throw new Error('Persistence metadata contract failed')
		equal(await driver.read(scope, 'new', { now: 5, ttlMs: 10 }), 'new')
		if ((await driver.entries(scope))[0]?.usedAt !== 5)
			throw new Error('Persistence LRU contract failed')
		await driver.mark(scope, 'new')
		const blockedWrite = await driver.write(scope, 'new', 'forbidden', policy)
		if (blockedWrite.admitted) throw new Error('Persistence marked admission contract failed')
		equal(await driver.read(scope, 'new'), 'new')
		equal(await driver.read(scope, 'new', { now: 6, ttlMs: 10 }), undefined)
		await driver.purge(scope)
		if (!(await driver.pending(scope)).includes('new'))
			throw new Error('Persistence marker contract failed')
		await driver.unmark(scope, 'new')
		await driver.mark(scope, null)
		await driver.write(scope, 'blocked', 'blocked', policy)
		equal(await driver.read(scope, 'blocked'), undefined)
		await driver.unmark(scope, null)
		await driver.mark(scope, 'one', 'two')
		const markers = await driver.pending(scope)
		if (!markers.includes('one') || !markers.includes('two'))
			throw new Error('Persistence grouped marker contract failed')
		await driver.unmark(scope, 'one')
		await driver.unmark(scope, 'two')
		await driver.write(scope, 'expired', 'old', policy)
		equal(await driver.read(scope, 'expired', { now: 11, ttlMs: 10 }), undefined)
		if ((await driver.entries(scope)).length !== 0)
			throw new Error('Persistence expiry contract failed')
		const bytes = { ...policy, maxEntries: 10, maxBytes: 6, maxEntryBytes: 4 }
		const oversized = await driver.write(scope, 'huge', '12345', bytes)
		if (oversized.admitted) throw new Error('Persistence per-entry byte contract failed')
		equal(await driver.read(scope, 'huge'), undefined)
		await driver.write(scope, 'replace', '1234', bytes)
		if ((await driver.write(scope, 'replace', '12345', bytes)).admitted)
			throw new Error('Persistence oversized replacement contract failed')
		equal(await driver.read(scope, 'replace'), undefined)
		if ((await driver.entries(scope)).length !== 0)
			throw new Error('Persistence oversized metadata contract failed')
		await driver.write(scope, 'bytes-old', '1234', bytes)
		const byteEviction = await driver.write(scope, 'bytes-new', '5678', { ...bytes, now: 2 })
		if (!byteEviction.admitted || !byteEviction.evicted.includes('bytes-old'))
			throw new Error('Persistence aggregate byte contract failed')
		equal(await driver.read(scope, 'bytes-old'), undefined)
		equal(await driver.read(scope, 'bytes-new'), '5678')
		if ((await driver.entries(scope)).length !== 1)
			throw new Error('Persistence byte metadata contract failed')
	} finally {
		for (const marker of await driver.pending(scope)) await driver.unmark(scope, marker)
		await driver.unmark(scope, 'new')
		await driver.unmark(scope, 'one')
		await driver.unmark(scope, 'two')
		await driver.unmark(scope, null)
		await driver.purge(scope)
		await driver.purge(other)
	}
}

function equal(actual: string | undefined, expected: string | undefined) {
	if (actual !== expected) throw new Error('Persistence contract failed')
}
