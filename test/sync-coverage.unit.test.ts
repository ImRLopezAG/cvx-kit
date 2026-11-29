import { expect, test } from 'vite-plus/test'
import { v } from 'convex/values'
import { defineFilterContract } from '../src/filters'
import { deriveCoverage, unsafeTrustGeneratedSyncManifest } from '../src/querying/shared/coverage'
const fields = defineFilterContract({
	score: v.number(),
	owner: v.string(),
	hidden: v.string(),
}).native
const definition = {
	format: 1,
	eligibility: 'coverage',
	fingerprint: 'f',
	fields,
	projection: ['score', 'owner'],
	order: 'asc',
} as const
const rows = [
	{ score: 1, owner: 'me' },
	{ score: 2, owner: 'you' },
	{ score: 3, owner: 'me' },
]

test('exhausted containment is complete; truncated containment and broadening are partial', () => {
	expect(deriveCoverage(definition, {}, { score: { gte: 2 } }, rows, true)).toEqual({
		coverage: 'complete',
		rows: rows.slice(1),
	})
	expect(deriveCoverage(definition, {}, { score: { gte: 2 } }, rows, false)?.coverage).toBe(
		'partial',
	)
	expect(deriveCoverage(definition, { owner: 'me' }, {}, [rows[0]], true)).toEqual({
		coverage: 'partial',
		rows: [rows[0]],
	})
	expect(
		deriveCoverage(definition, { score: { gte: 1 } }, { score: { gt: 2 } }, rows, true)?.coverage,
	).toBe('complete')
	expect(
		deriveCoverage(definition, { score: { gt: 2 } }, { score: { gte: 2 } }, rows, true)?.coverage,
	).toBe('partial')
})
test('unsupported predicates and hidden fields yield unknown, even when no row is returned', () => {
	for (const filters of [
		{ hidden: 'secret' },
		{ score: { contains: 1 } },
		{ score: [1, 2] },
		{ or: [{ hidden: 'x' }, { score: 1 }] },
	])
		expect(deriveCoverage(definition, {}, filters, [], true)).toBeUndefined()
	expect(deriveCoverage(definition, { hidden: 'secret' }, {}, rows, true)).toBeUndefined()
})
test('the explicit generated-manifest trust boundary preserves exact-only metadata', () => {
	const manifest = unsafeTrustGeneratedSyncManifest({
		browse: definition,
		arbitrary: { eligibility: 'exact', fingerprint: '' },
	})
	expect(manifest.arbitrary.eligibility).toBe('exact')
})
