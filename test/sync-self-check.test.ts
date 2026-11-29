// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { createMemoryPersistence, checkPersistenceReport } from '../src/sync'

test('self-check attempts every disposable cleanup after a marker read failure', async () => {
	const base = createMemoryPersistence(),
		touched = new Set<string>(),
		purged: string[] = [],
		cleared: (string | null)[] = []
	await base.write('host/real', 'keep', 'untouched')
	const report = await checkPersistenceReport({
		...base,
		async write(scope, key, bytes, policy) {
			touched.add(scope)
			return base.write(scope, key, bytes, policy)
		},
		async pending() {
			throw new Error('pending failed')
		},
		async unmark(scope, key, expected) {
			cleared.push(key)
			if (key === 'new') throw new Error('unmark failed')
			await base.unmark(scope, key, expected)
		},
		async purge(scope) {
			purged.push(scope)
			await base.purge(scope)
		},
	})
	expect(report.status).toBe('failed')
	for (const scope of touched) {
		expect(purged).toContain(scope)
		expect(await base.entries(scope)).toEqual([])
	}
	expect(cleared).toContain(null)
	expect(cleared).toContain('two')
	expect(report).toMatchObject({ cleanup: { status: 'failed' } })
	expect(JSON.stringify(report)).toContain('pending failed')
	expect(JSON.stringify(report)).toContain('unmark failed')
	expect(purged.every((scope) => scope.startsWith('cvx-kit/conformance/'))).toBe(true)
	expect(await base.read('host/real', 'keep')).toBe('untouched')
})
