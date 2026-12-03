// @vitest-environment node
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vite-plus/test'
import { run } from '../index.mjs'

function migrate(files, body) {
	const root = mkdtempSync(join(tmpdir(), 'cvx-migration-dry-run-'))
	try {
		for (const [path, source] of Object.entries(files)) {
			mkdirSync(join(root, path, '..'), { recursive: true })
			writeFileSync(join(root, path), source)
		}
		return body(root)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

it('reports a renamed contract whose imported schema remains Zod', () => {
	migrate(
		{
			'validators.ts':
				"import { z } from 'zod'\nexport const dateRange = z.object({}).superRefine(() => {})",
			'contracts.ts':
				"import { zodContract } from 'cvx-kit/contracts'\nimport { dateRange } from './validators'\nexport const reportInput = zodContract(dateRange)",
		},
		(root) => {
			const { report } = run(['.', '--write'], root)
			const file = report.files.find(({ path }) => path === 'contracts.ts')
			expect(file.skipped).toContainEqual(
				expect.objectContaining({ line: 3, text: 'dateRange', code: 'contract-schema-unproven' }),
			)
			expect(report.codes['contract-schema-unproven']).toContain('kContract')
			const second = run(['.'], root).report
			expect(second.files.find(({ path }) => path === 'contracts.ts').skipped).toContainEqual(
				expect.objectContaining({ code: 'contract-schema-unproven', text: 'dateRange' }),
			)
		},
	)
})

it.each([
	"export const tasks = zodTable('tasks', { name: z.string() })",
	"const withShared = createTable({ shared: z.string() }); export const tasks = withShared('tasks', { name: z.string() })",
])(
	'proves migrated contract schemas and table DTO chains across files on both runs: %s',
	(table) => {
		migrate(
			{
				'contracts.ts':
					"import { z } from 'zod'\nimport { zodContract } from 'cvx-kit/contracts'\nexport const input = zodContract(z.object({ name: z.string() }))",
				'tables.ts':
					"import { z } from 'zod'\nimport { zodTable, createTable } from 'cvx-kit/zod-table'\n" +
					table,
				'use.ts':
					"import { input } from './contracts'\nimport { tasks } from './tables'\nimport { query } from './functions'\nconst taskDto = tasks.dto({ _id: true }).nullable().optional()\nexport const get = query({ args: input.schema, returns: taskDto, handler })",
			},
			(root) => {
				const first = run(['.', '--write'], root).report
				expect(first.totals).toEqual({})
				const second = run(['.', '--write'], root).report
				expect(second.totals).toEqual({})
				expect(second.info).toEqual({})
				expect(second.summary.rewritten).toBe(0)
			},
		)
	},
)

it.each([
	'z.object({ a: z.string() }).and(z.object({ b: z.string() }))',
	'z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() }))',
])('reports an intersection with actionable guide advice: %s', (expression) => {
	migrate(
		{ 'schema.ts': `import { z } from 'zod'\nexport const schema = ${expression}` },
		(root) => {
			const { report } = run(['.'], root)
			expect(report.files[0].skipped).toContainEqual(
				expect.objectContaining({ line: 2, code: 'intersection' }),
			)
			expect(report.codes.intersection).toContain('#intersections')
		},
	)
})

it('includes safeParse error consumers in test directories in the migration report', () => {
	migrate(
		{
			'convex/schema.ts': "import { z } from 'zod'\nexport const schema = z.string()",
			'test/schema.test.ts':
				"import { schema } from '../convex/schema'\nconst result = schema.safeParse(123)\nif (!result.success) expect(result.error.issues).toHaveLength(1)",
		},
		(root) => {
			const { report } = run(['convex', 'test', '--write'], root)
			expect(
				report.files.find(({ path }) => path === 'test/schema.test.ts').skipped,
			).toContainEqual(
				expect.objectContaining({ line: 3, text: 'result.error', code: 'zod-introspection' }),
			)
		},
	)
})

it.each(['', '// cvx-kit-codemod: keep-zod\n'])(
	'hints about namespace imports for intentionally retained Zod: %s',
	(marker) => {
		migrate(
			{
				'http.ts': `${marker}import { z } from 'zod'\nconst hook = z.object({}).superRefine(() => {})`,
			},
			(root) => {
				const { report, summary } = run(['.'], root)
				expect(report.info['kept-zod-import']).toBe(1)
				expect(summary).toContain('import * as z')
				expect(summary).toContain('keep-zod')
			},
		)
	},
)

it('reports awaited safeParseAsync errors across statements without flagging unrelated results', () => {
	migrate(
		{
			'schema.ts': "import { z } from 'zod'\nexport const schema = z.string()",
			'test.ts':
				"import { schema } from './schema'\nconst result = await schema.safeParseAsync(123)\nif (!result.success) console.log(result.error.issues)\nfunction unrelated(result) { return result.error }",
		},
		(root) => {
			const { report } = run(['.'], root)
			expect(report.files.find(({ path }) => path === 'test.ts').skipped).toEqual([
				expect.objectContaining({ line: 3, text: 'result.error', code: 'zod-introspection' }),
			])
		},
	)
})
