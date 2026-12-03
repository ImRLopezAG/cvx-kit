import { expect, test } from 'vite-plus/test'
import { outboxCharge } from '../src/sync/outbox-records'
import { type SyncQueuedWrite } from '../src/sync/outbox-state'

test('admission reservation pays for dependency, claim and saved-result metadata', () => {
	const entry: SyncQueuedWrite = {
		id: 'write',
		name: 'patch',
		fingerprint: 'v1',
		createdAt: 1,
		args: JSON.stringify({ id: 'sync:local:parent', name: '"'.repeat(1000) }),
	}
	const admitted = outboxCharge(entry)
	entry.dependsOn = 'parent'
	entry.owner = 'session'
	entry.leaseUntil = Date.now() + 30000
	expect(outboxCharge(entry)).toBe(admitted)
	entry.originalArgs = entry.args
	entry.args = JSON.stringify({ id: 'real-id', name: '"'.repeat(1000) })
	entry.result = 'null'
	expect(outboxCharge(entry)).toBe(admitted)
	expect(outboxCharge(entry)).toBeGreaterThanOrEqual(
		new TextEncoder().encode(JSON.stringify(entry)).byteLength,
	)
})
