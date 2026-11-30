// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { durabilityLedger } from '../src/sync/ledger'
import { ScopeRetiredError } from '../src/sync/opened-scopes'

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Predicate classifies opaque ledger cancellation errors.
const retired = (error: unknown) => error instanceof ScopeRetiredError

test('terminal retirement ignores every typed cancellation but still reports a separate disk error', async () => {
	const ledger = durabilityLedger()
	const disk = new Error('disk unavailable')
	await expect(
		ledger.run('retired', 'queue', undefined, async () => {
			throw new ScopeRetiredError()
		}),
	).rejects.toThrow()
	await expect(
		ledger.run('disk', 'cache', undefined, async () => {
			throw disk
		}),
	).rejects.toBe(disk)
	await expect(ledger.wait(undefined, retired)).rejects.toBe(disk)
})

test('typed cancellation remains an error outside terminal retirement', async () => {
	const ledger = durabilityLedger()
	const failure = new ScopeRetiredError()
	await expect(
		ledger.run('retired', 'queue', undefined, async () => {
			throw failure
		}),
	).rejects.toBe(failure)
	await expect(ledger.wait()).rejects.toBe(failure)
	await expect(ledger.wait(undefined, retired)).resolves.toBeUndefined()
})
