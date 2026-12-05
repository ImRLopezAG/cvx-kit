// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'
import {
	assertParity,
	buildCase,
	caseList,
	prepareV1,
	runChild,
	writeLoader,
} from '../scripts/bench-request.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cvx-bench-request-test-'))
// Published v1 is verified and restored independently of local Git history.
const v1 = prepareV1()
afterAll(() => {
	rmSync(dir, { recursive: true, force: true })
	v1.cleanup?.()
})

const cases = caseList
const built = {}
let loader
beforeAll(async () => {
	loader = writeLoader(dir)
	for (const item of cases) {
		const out = join(dir, `${item.name.replaceAll(' ', '-')}.mjs`)
		built[item.name] = { out, bundle: await buildCase(item, out, v1.root) }
	}
}, 60_000)

describe('request fixtures', () => {
	it.each(['v2 getter'])(
		'%s bundles, evaluates, registers five functions and calls each one',
		(name) => {
			const check = runChild(loader, built[name].out, 'check')
			expect(Object.keys(check.snapshot)).toEqual(['create', 'update', 'get', 'list', 'archive'])
			expect(check.results.create._id).toEqual(expect.any(String))
			expect(check.results.list).toEqual([])
			expect(check.rejected).toBe(true)
			const sample = runChild(loader, built[name].out, 'request')
			for (const key of ['load', 'retainedMB', 'tables', 'auth', 'registration', 'firstCall'])
				expect(sample[key], key).toEqual(expect.any(Number))
		},
	)

	it('v2 pushes the same exportArgs/exportReturns JSON and call results as v1 (8d979a5)', () => {
		const reference = runChild(loader, built['v1 eager'].out, 'check')
		for (const name of ['v1 getter', 'v2 eager', 'v2 getter'])
			assertParity(reference, runChild(loader, built[name].out, 'check'), name)
	})

	// Without this, a parity helper that always passes would make the v1 parity test vacuous.
	it('parity check fails on a differing export', () => {
		const reference = runChild(loader, built['v2 eager'].out, 'check')
		const changed = structuredClone(reference)
		changed.snapshot.get[1] = '"null"'
		expect(() => assertParity(reference, changed, 'changed')).toThrow(/exportReturns\(\) of get/)
	})
})

describe('bundle attribution', () => {
	it('v2 carries no Zod', () => {
		for (const name of ['v2 eager', 'v2 getter']) {
			const { bundle } = built[name]
			expect(bundle.packages.zod ?? 0, name).toBe(0)
			for (const file of Object.keys(bundle.files))
				expect(file).not.toMatch(/src\/zod|convex-helpers\/(?:dist\/)?server\/zod/)
		}
	})
})
