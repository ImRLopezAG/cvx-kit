// @vitest-environment node
import { expect, it } from 'vite-plus/test'
import { REPORT_FIXES } from '../report-codes.mjs'
import { buildReport, formatSummary } from '../report.mjs'
import { transformSource } from '../transform.mjs'

const notes = (result) =>
	result.info
		.filter(({ code }) => code === 'return-unprojected')
		.map(({ line, column, text }) => ({ line, column, text }))

it('reports the returned expression with its position and the projection advice', () => {
	const source = `import { z } from 'zod'
import { query } from './_generated/server'
export const get = query({
  args: { id: z.string() },
  returns: z.object({ name: z.string() }),
  handler: async (ctx, { id }) => ctx.db.get(id),
})`
	const result = transformSource('get.ts', source)
	expect(result.status).toBe('rewritten')
	expect(notes(result)).toEqual([{ line: 6, column: 35, text: 'ctx.db.get(id)' }])
	const summary = formatSummary(buildReport([result]), false)
	expect(summary).toContain(`return-unprojected: 1. ${REPORT_FIXES['return-unprojected']}`)
	expect(REPORT_FIXES['return-unprojected']).toMatch(/fields `returns` declares/)
	expect(REPORT_FIXES['return-unprojected']).not.toContain('\n')
})

it('reports a handler whose statement stays Zod', () => {
	const source = `import { z } from 'zod'
import { query } from './_generated/server'
export const get = query({
  args: { id: z.string() },
  returns: z.object({ name: z.string() }).catchall(z.string()),
  handler: async (ctx, { id }) => ({ ...(await ctx.db.get(id)) }),
})`
	const result = transformSource('held.ts', source)
	expect(result.status).toBe('kept')
	expect(result.skipped.map(({ code }) => code)).toEqual(['catchall'])
	expect(notes(result)).toEqual([{ line: 6, column: 35, text: '({ ...(await ctx.db.get(id)) })' }])
})

it('reports a handler in a file kept by the marker', () => {
	const source = `// cvx-kit-codemod: keep-zod
import { z } from 'zod'
import { query } from './_generated/server'
export const list = query({
  args: {},
  returns: z.array(z.object({ name: z.string() })),
  handler: (ctx) => ctx.db.query('rows').collect(),
})`
	const result = transformSource('kept.ts', source)
	expect(result.status).toBe('kept')
	expect(notes(result)).toEqual([{ line: 7, column: 21, text: "ctx.db.query('rows').collect()" }])
})

it('ignores call arguments that are not function definitions', () => {
	const source = `import { query } from './_generated/server'
export const rows = helper({ returns: 1, run: (ctx, { id }) => ctx.db.get(id) })
export const get = query({ args: {}, returns: Row, handler: undefined })`
	expect(notes(transformSource('other.ts', source))).toEqual([])
})
