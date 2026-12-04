// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vite-plus/test'
import { extractPublishedRelease } from '../scripts/legacy-release.mjs'

it('refuses altered cached release bytes instead of trusting or executing them', () => {
	const cacheDir = mkdtempSync(join(tmpdir(), 'legacy-integrity-test-'))
	try {
		writeFileSync(join(cacheDir, 'cvx-kit-2.0.0-rc.21.tgz'), 'altered archive')
		expect(() => extractPublishedRelease('2.0.0-rc.21', { cacheDir })).toThrow('integrity mismatch')
	} finally {
		rmSync(cacheDir, { recursive: true, force: true })
	}
})

it('refuses releases without a checked-in integrity pin', () => {
	expect(() => extractPublishedRelease('latest')).toThrow('No pinned legacy release')
})
