import { describe, expect, it } from 'vite-plus/test'

import { createAgentTools } from '../src/agent-tools'
import { toJsonSchema } from '../src/json-schema'
import { k } from '../src/k'
import { kTable } from '../src/table'

const documents = kTable(
	'documents',
	{
		title: k.string().describe('Document title'),
		ownerId: k.id('users'),
		secretNote: k.string(),
	},
	{ commandFields: ['title'] },
)

describe('createAgentTools', () => {
	it('emits only the kinds with handlers, named <table>_<verb>', () => {
		const tools = createAgentTools(documents, {
			create: async () => null,
			get: async () => null,
		})
		expect(Object.keys(tools).sort()).toEqual(['documents_create', 'documents_get'])
		expect(tools.documents_get?.description).toContain('documents')
	})

	it('ids present as plain strings in generated JSON schemas', () => {
		const tools = createAgentTools(documents, {
			update: async () => null,
			get: async () => null,
		})
		const getSchema = toJsonSchema(tools.documents_get!.args)
		expect(getSchema.properties?.id).toMatchObject({ type: 'string' })
		const updateSchema = toJsonSchema(tools.documents_update!.args)
		expect(updateSchema.properties?.id).toMatchObject({ type: 'string' })
	})

	it('field descriptions carry into the generated JSON schemas', () => {
		const tools = createAgentTools(documents, {
			create: async () => null,
			update: async () => null,
		})
		expect(toJsonSchema(tools.documents_create!.args).properties?.title).toEqual({
			type: 'string',
			description: 'Document title',
		})
		expect(
			toJsonSchema(tools.documents_update!.args).properties?.data?.properties?.title,
		).toMatchObject({ type: 'string', description: 'Document title' })
	})

	it('args implement Standard Schema v1 and reject unknown fields with VALIDATION', async () => {
		const tools = createAgentTools(documents, { create: async () => null })
		const args = tools.documents_create!.args
		expect(args['~standard'].version).toBe(1)
		expect(await args['~standard'].validate({ title: 'Plan' })).toEqual({
			value: { title: 'Plan' },
		})
		expect(args.safeParse({ title: 'Plan', secretNote: 'leak' })).toMatchObject({
			success: false,
			issues: [{ code: 'unrecognized_key', path: ['secretNote'] }],
		})
		expect(() => args.parse({ title: 'Plan', secretNote: 'leak' })).toThrow(
			expect.objectContaining({ data: expect.objectContaining({ code: 'VALIDATION' }) }),
		)
	})
})
