import { SyncError } from './errors'
import { normalizeError } from '../normalize-error'
import type { PersistenceCleanup, SyncPersistence } from './persistence'
import { outboxCharge } from './outbox-records'
import { refusalIdentity } from './refusal'

/** Deferred conformance checks; the public wrapper initializes cleanup before loading. */
export async function runPersistenceCheck(
	driver: SyncPersistence,
	observe: (cleanup: PersistenceCleanup) => void,
	cleanup: PersistenceCleanup,
): Promise<void> {
	const [scope, other] = cleanup.scopes
	let original: unknown
	let failed = false
	const knownMarkers = new Set<string | null>(['new', 'one', 'two', 'owned', null])
	const envelope = '{"page":[],"continueCursor":"","isDone":true,"splitCursor":null}'
	try {
		if (driver.outbox) {
			const item = { id: 'queued', name: 'test:write', args: '{}', fingerprint: 'v1', createdAt: 1 }
			await driver.outbox(scope, (state) => {
				state.entries.push(item)
			})
			const queued = await driver.outbox(scope, (state) => state.entries)
			if (
				queued.length !== 1 ||
				queued[0].id !== 'queued' ||
				(await driver.outbox(other, (state) => state.entries)).length
			)
				throw new SyncError('Persistence outbox scope/admission contract failed')
			queued.length = 0
			let rejected = false
			try {
				await driver.outbox(scope, (state) => {
					state.entries.length = 0
					throw new SyncError('outbox rollback')
				})
			} catch {
				rejected = true
			}
			await driver.purge(scope)
			if (!rejected || (await driver.outbox(scope, (state) => state.entries)).length !== 1)
				throw new SyncError('Persistence outbox atomicity/isolation contract failed')
			await driver.outbox(scope, (state) => {
				state.entries.push({ ...item, id: 'second', clientKey: 'sync:local:second' })
			})
			const metadata = await driver.outbox(
				scope,
				(state) => ({ n: state.entries.length, count: state.count, bytes: state.bytes }),
				{},
			)
			if (metadata.n !== 0 || metadata.count !== 2 || !(metadata.bytes! > 0))
				throw new SyncError('Persistence outbox record selection/accounting contract failed')
			const selected = await driver.outbox(
				scope,
				(state) => {
					if (state.entries.length !== 1 || state.entries[0].id !== 'queued')
						throw new SyncError('Persistence outbox head selection failed')
					state.entries[0].owner = 'claim'
					return state.entries[0]
				},
				{ head: true },
			)
			selected.owner = 'escaped'
			const exact = await driver.outbox(scope, (state) => state.entries, {
				clientKeys: ['sync:local:second'],
			})
			if (exact.length !== 1 || exact[0].id !== 'second')
				throw new SyncError('Persistence outbox client selection failed')
			await driver.outbox(
				scope,
				(state) => {
					state.entries = []
				},
				{ ids: ['queued'] },
			)
			const remaining = await driver.outbox(scope, (state) => state.entries)
			if (remaining.length !== 1 || remaining[0].id !== 'second')
				throw new SyncError('Persistence outbox selected removal erased a peer record')
			await driver.outbox(scope, (state) => {
				state.failed.push({
					id: 'failed',
					name: item.name,
					args: item.args,
					message: 'rejected',
					createdAt: 1,
				})
			})
			await driver.outbox(
				scope,
				(state) => {
					if (state.entries.length || state.failed.length !== 1 || state.failed[0].id !== 'failed')
						throw new SyncError('Persistence outbox failed selection contract failed')
					state.failed = []
				},
				{ failed: true },
			)
			const afterFailed = await driver.outbox(scope, (state) => state)
			if (
				afterFailed.failed.length ||
				afterFailed.entries.length !== 1 ||
				afterFailed.entries[0].id !== 'second' ||
				afterFailed.count !== 1 ||
				afterFailed.bytes !== outboxCharge(remaining[0])
			)
				throw new SyncError('Persistence outbox failed removal/accounting contract failed')
		}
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
		knownMarkers.add(refusal)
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
			throw new SyncError('Persistence refusal marker contract failed')
		for (const key of aliases) {
			equal(await driver.read(scope, key), undefined)
			if ((await driver.write(scope, key, 'stale'))?.admitted)
				throw new SyncError('Persistence refusal admission contract failed')
			await driver.remove(scope, key)
		}
		if (!(await driver.pending(scope)).includes(refusal))
			throw new SyncError('Persistence refusal survives deletion contract failed')
		await driver.unmark(scope, refusal)
		await driver.write(scope, aliases[0]!, envelope)
		equal(await driver.read(scope, aliases[0]!), envelope)
		await driver.remove(scope, aliases[0]!)

		const policy = { now: 1, maxEntries: 1, maxBytes: 10, maxEntryBytes: 10, ttlMs: 10 }
		await driver.write(scope, 'old', 'old', policy)
		const admitted = await driver.write(scope, 'new', 'new', { ...policy, now: 2 })
		if (!admitted?.admitted || !admitted.evicted.includes('old'))
			throw new SyncError('Persistence admission contract failed')
		equal(await driver.read(scope, 'old'), undefined)
		if ((await driver.entries(scope)).length !== 1)
			throw new SyncError('Persistence metadata contract failed')
		equal(await driver.read(scope, 'new', { now: 5, ttlMs: 10 }), 'new')
		if ((await driver.entries(scope))[0]?.usedAt !== 5)
			throw new SyncError('Persistence LRU contract failed')
		await driver.mark(scope, 'new')
		const blockedWrite = await driver.write(scope, 'new', 'forbidden', policy)
		if (blockedWrite.admitted) throw new SyncError('Persistence marked admission contract failed')
		equal(await driver.read(scope, 'new'), 'new')
		equal(await driver.read(scope, 'new', { now: 6, ttlMs: 10 }), undefined)
		await driver.purge(scope)
		if (!(await driver.pending(scope)).includes('new'))
			throw new SyncError('Persistence marker contract failed')
		await driver.unmark(scope, 'new')
		await driver.mark(scope, null)
		await driver.write(scope, 'blocked', 'blocked', policy)
		equal(await driver.read(scope, 'blocked'), undefined)
		await driver.unmark(scope, null)
		await driver.mark(scope, 'one', 'one', 'two')
		const markers = await driver.pending(scope)
		if (markers.length !== 2 || !markers.includes('one') || !markers.includes('two'))
			throw new SyncError('Persistence grouped marker contract failed')
		await driver.unmark(scope, 'one')
		await driver.unmark(scope, 'two')
		await driver.write(scope, 'expired', 'old', { ...policy, now: 20 })
		equal(await driver.read(scope, 'expired', { now: 30, ttlMs: 10 }), undefined)
		if ((await driver.entries(scope)).length !== 0)
			throw new SyncError('Persistence expiry contract failed')
		const bytes = { ...policy, maxEntries: 10, maxBytes: 6, maxEntryBytes: 4 }
		const oversized = await driver.write(scope, 'huge', '12345', bytes)
		if (oversized.admitted) throw new SyncError('Persistence per-entry byte contract failed')
		equal(await driver.read(scope, 'huge'), undefined)
		await driver.write(scope, 'replace', '1234', bytes)
		if ((await driver.write(scope, 'replace', '12345', bytes)).admitted)
			throw new SyncError('Persistence oversized replacement contract failed')
		equal(await driver.read(scope, 'replace'), undefined)
		if ((await driver.entries(scope)).length !== 0)
			throw new SyncError('Persistence oversized metadata contract failed')
		await driver.write(scope, 'bytes-old', '1234', bytes)
		const byteEviction = await driver.write(scope, 'bytes-new', '5678', { ...bytes, now: 2 })
		if (!byteEviction.admitted || !byteEviction.evicted.includes('bytes-old'))
			throw new SyncError('Persistence aggregate byte contract failed')
		equal(await driver.read(scope, 'bytes-old'), undefined)
		equal(await driver.read(scope, 'bytes-new'), '5678')
		if ((await driver.entries(scope)).length !== 1)
			throw new SyncError('Persistence byte metadata contract failed')
		await driver.purge(scope)
		await driver.write(scope, 'clock', 'clock', { ...policy, now: 100 })
		await driver.read(scope, 'clock', { now: 90, ttlMs: 10 })
		if ((await driver.entries(scope))[0]?.usedAt !== 100)
			throw new SyncError('Persistence monotonic clock contract failed')
		await driver.write(scope, 'new-clock', 'row', { ...policy, maxEntries: 2, now: 80 })
		if ((await driver.entries(scope)).find((e) => e.key === 'new-clock')?.usedAt !== 100)
			throw new SyncError('Persistence monotonic admission contract failed')
		{
			const older = await driver.mark(scope, 'owned')
			await driver.mark(scope, 'owned')
			if (!older?.[0]) throw new SyncError('Persistence marker receipt contract failed')
			await driver.unmark(scope, 'owned', older[0].generation)
			if (!(await driver.pending(scope)).includes('owned'))
				throw new SyncError('Persistence marker ownership contract failed')
		}
	} catch (error) {
		original = error
		failed = true
	} finally {
		async function attempt(scope: string, operation: string, action: () => Promise<void>) {
			try {
				await action()
			} catch (error) {
				cleanup.failures.push({
					scope,
					operation,
					message: error instanceof Error ? error.message : String(error),
				})
			}
		}
		for (const target of cleanup.scopes) {
			const keys = new Set(target === scope ? knownMarkers : [])
			await attempt(target, 'pending', async () => {
				for (const marker of await driver.pending(target)) keys.add(marker)
			})
			for (const key of keys)
				await attempt(target, 'unmark:' + JSON.stringify(key), () => driver.unmark(target, key))
			if (driver.outbox)
				await attempt(target, 'outbox', async () => {
					await driver.outbox!(target, (state) => {
						state.entries = []
						state.failed = []
						state.held = false
					})
				})
			await attempt(target, 'purge', async () => {
				await driver.purge(target)
			})
		}
		cleanup.status = cleanup.failures.length ? 'failed' : 'passed'
		observe(cleanup)
	}
	// Preserve the original rejection object; structured reports retain every cleanup failure.
	if (failed) throw original
	if (cleanup.failures.length)
		throw normalizeError(
			new AggregateError(
				cleanup.failures.map(
					(failure) => new SyncError(failure.operation + ': ' + failure.message),
				),
				cleanup.failures.map((failure) => failure.operation + ': ' + failure.message).join('; '),
			),
			'SYNC_FAILED',
		)
}

function equal(actual: string | undefined, expected: string | undefined) {
	if (actual !== expected) throw new SyncError('Persistence contract failed')
}
