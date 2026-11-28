// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vite-plus/test'
import { run } from '../tools/codemod-v2/index.mjs'
import { transformSource } from '../tools/codemod-v2/transform.mjs'

it('reports written site positions on the first write and source positions on a dry run', () => {
	const root = mkdtempSync(join(tmpdir(), 'cvx-rc4-'))
	try {
		const path = join(root, 'input.ts')
		const source = [
			"import { z } from 'zod'",
			"import { k } from 'cvx-kit'",
			"import { foreign } from '@sdk/contracts'",
			'export const good = z.number()',
			'export const input = z.object({ foreign })',
		].join('\n')
		writeFileSync(path, source)
		const dry = run([path], root).report.files[0]
		expect(dry.skipped[0].line).toBe(5)
		expect(dry.info.find((site) => site.code === 'number-finite-preserved').line).toBe(4)
		expect(readFileSync(path, 'utf8')).toBe(source)
		const first = run([path, '--write'], root).report.files[0]
		const written = readFileSync(path, 'utf8')
		expect(written.split('\n')[3]).toContain('k.object({ foreign })')
		expect(first.skipped[0].line).toBe(4)
		const number = first.info.find((site) => site.code === 'number-finite-preserved')
		expect(number.line).toBe(3)
		expect(written.split('\n')[number.line - 1].slice(number.column - 1)).toBe(
			'k.number().finite()',
		)
		expect(
			written
				.split('\n')
				[first.skipped[0].line - 1].slice(first.skipped[0].column - 1, first.skipped[0].column + 6),
		).toBe('foreign')
		const second = run([path, '--write'], root).report.files[0]
		expect(second.skipped).toEqual(first.skipped)
		expect(readFileSync(path, 'utf8')).toBe(written)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it('reports a foreign mask receiver once as a foreign schema', () => {
	const result = transformSource(
		'contracts.ts',
		[
			"import { defineDomainContract } from 'cvx-kit/contracts'",
			"import { foreign } from '@sdk/contracts'",
			'export const contract = defineDomainContract({ commands: { sign: { input: foreign.omit({ id: true }) } } })',
		].join('\n'),
	)
	expect(result.skipped.map((site) => site.code)).toEqual(['zod-foreign-schema'])
	expect(result.output).toContain('foreign.omit({ id: true })')
})

it('classifies standalone foreign masks while preserving unknown receiver reports', () => {
	const result = transformSource(
		'contracts.ts',
		[
			"import { foreign } from '@sdk/contracts'",
			'const alias = foreign',
			'export const input = alias.pick({ id: true })',
			'export const other = unknown.omit({ id: true })',
		].join('\n'),
	)
	expect(result.skipped.map((site) => site.code)).toEqual(['zod-foreign-schema', 'unproven-mask'])
})
