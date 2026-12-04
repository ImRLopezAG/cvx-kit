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

for (const order of ['disk first', 'cancellation first'] as const)
	test(`same-ID sequential ${order} preserves disk failure until successful recovery`, async () => {
		const ledger = durabilityLedger()
		const disk = new Error('disk unavailable')
		const cancellation = new ScopeRetiredError()
		for (const failure of order === 'disk first' ? [disk, cancellation] : [cancellation, disk])
			await expect(
				ledger.run('queue', 'queue', undefined, async () => {
					throw failure
				}),
			).rejects.toBe(failure)
		await expect(ledger.wait(undefined, retired)).rejects.toBe(disk)
		await ledger.run('queue', 'queue', undefined, async () => false)
		await expect(ledger.wait(undefined, retired)).rejects.toBe(disk)
		await ledger.run('queue', 'queue', undefined, async () => undefined)
		await expect(ledger.wait()).resolves.toBeUndefined()
	})

for (const issueOrder of ['disk first', 'cancellation first'] as const)
	for (const completionOrder of ['disk first', 'cancellation first'] as const)
		test(`same-ID overlap issued ${issueOrder}, completed ${completionOrder} preserves disk failure`, async () => {
			const ledger = durabilityLedger()
			const disk = new Error('disk unavailable')
			const cancellation = new ScopeRetiredError()
			let rejectDisk!: (error: Error) => void
			let rejectCancellation!: (error: Error) => void
			const diskAction = () =>
				ledger.run(
					'queue',
					'queue',
					undefined,
					() =>
						new Promise<void>((_yes, no) => {
							rejectDisk = no
						}),
				)
			const cancellationAction = () =>
				ledger.run(
					'queue',
					'queue',
					undefined,
					() =>
						new Promise<void>((_yes, no) => {
							rejectCancellation = no
						}),
				)
			let diskWork!: Promise<void>
			let cancellationWork!: Promise<void>
			if (issueOrder === 'disk first') {
				diskWork = diskAction()
				cancellationWork = cancellationAction()
			} else {
				cancellationWork = cancellationAction()
				diskWork = diskAction()
			}
			const diskRejected = expect(diskWork).rejects.toBe(disk)
			const cancellationRejected = expect(cancellationWork).rejects.toBe(cancellation)
			if (completionOrder === 'disk first') {
				rejectDisk(disk)
				await diskRejected
				rejectCancellation(cancellation)
				await cancellationRejected
			} else {
				rejectCancellation(cancellation)
				await cancellationRejected
				rejectDisk(disk)
				await diskRejected
			}
			await expect(ledger.wait(undefined, retired)).rejects.toBe(disk)
			await ledger.run('queue', 'queue', undefined, async () => undefined)
			await expect(ledger.wait()).resolves.toBeUndefined()
		})

test('a later successful retry stays recovered after an older operation fails', async () => {
	const ledger = durabilityLedger()
	let rejectDisk!: (error: Error) => void
	const diskWork = ledger.run(
		'queue',
		'queue',
		undefined,
		() =>
			new Promise<void>((_yes, no) => {
				rejectDisk = no
			}),
	)
	const disk = new Error('old disk failure')
	const rejected = expect(diskWork).rejects.toBe(disk)
	await ledger.run('queue', 'queue', undefined, async () => undefined)
	await expect(
		ledger.run('queue', 'queue', undefined, async () => {
			throw new ScopeRetiredError()
		}),
	).rejects.toThrow()
	rejectDisk(disk)
	await rejected
	await expect(ledger.wait(undefined, retired)).resolves.toBeUndefined()
})
