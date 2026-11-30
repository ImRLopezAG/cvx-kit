import { test, expect } from 'vite-plus/test'
import { writeQueue } from '../src/sync/write-queue'
import { outboxCharge } from '../src/sync/outbox-records'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { storageKinds, testStorage } from './fixture-sync/stores'
const desc = {
	format: 1,
	eligibility: 'write',
	fingerprint: 'x',
	table: 'items',
	operation: 'patch',
	fields: ['name'],
	validators: {},
	server: [],
	constraints: {},
	idArg: 'id',
	lifetimeMs: 60000,
} as const
const manifest = unsafeTrustGeneratedSyncManifest({
	patch: desc,
	insert: { ...desc, operation: 'insert' },
})
for (const kind of storageKinds)
	for (const character of ['"', '\\', '\n'])
		for (const limit of [80000, 140000])
			test(`${kind} escaped dependency ${JSON.stringify(character)} stays within ${limit} bytes`, async () => {
				const fixture = await testStorage(kind),
					base = fixture.store.outbox!
				let online = false,
					peak = 0,
					violation = false,
					accountingMismatch = false
				// SAFETY: metering forwards the generic atomic outbox result unchanged and inspects through the same driver API.
				const storage = {
					...fixture.store,
					outbox: (async (...args: Parameters<typeof base>) => {
						const result = await base(...args)
						await base('A', (state) => {
							peak = Math.max(peak, state.bytes ?? 0)
							violation ||= (state.bytes ?? 0) > limit
							accountingMismatch ||=
								state.bytes !==
								[...state.entries, ...state.failed].reduce(
									(sum, entry) => sum + outboxCharge(entry),
									0,
								)
						})
						return result
					}) as typeof base,
				}
				const q = writeQueue({
					scope: 'A',
					storage,
					durable: false,
					manifest,
					options: { maxBytes: limit },
					online: () => online,
					ledger: (f) => f(),
					confirmed: () => {},
					execute: async (name) => (name === 'insert' ? 'real-id' : null),
					activate: (_e, answer) => answer(),
				})
				await q.ready
				const a = q
					.enqueue('insert', { name: 'new' }, { clientKey: 'sync:local:bytes' })
					.catch((e) => e)
				const b = q
					.enqueue('patch', { id: 'sync:local:bytes', name: character.repeat(10000) })
					.catch((e) => e)
				try {
					await q.flush()
					online = true
					await q.flush()
					await a
					const result = await b
					if (limit === 80000 && character !== '\n') expect(result).toBeInstanceOf(Error)
					else expect(result).toBe(null)
					expect(violation).toBe(false)
					expect(accountingMismatch).toBe(false)
					expect(peak).toBeLessThanOrEqual(limit)
				} finally {
					q.close()
					await Promise.all([a, b])
					await fixture.cleanup()
				}
			})
