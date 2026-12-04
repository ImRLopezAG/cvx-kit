// @vitest-environment node
import { defineSchema, type DataModelFromSchemaDefinition } from 'convex/server'
import { defineTestApp } from 'convex-test'
import { expect, test } from 'vite-plus/test'
import { k } from '../src/k'
import { kTable } from '../src/table'
import { defineRelations } from '../src/relations'
import { createQueryEngine } from '../src/querying'
import { syncEngineKTable, syncEngineTable } from '../src/sync/server'
import { cursor, managed } from './fixture-querying/scalar'

// An app that registers the sync ledger in its relations registry, as the kit tells it to.
function app() {
	const notes = kTable('notes', { text: k.string() })
	const sync_engine = syncEngineKTable()
	const relations = defineRelations({ notes, sync_engine }, () => ({}))
	const schema = defineSchema({ notes: notes.table, sync_engine: sync_engine.table })
	return { relations, schema }
}

test('a relations registry that owns the sync ledger computes its identity', () => {
	const { relations } = app()
	expect(relations.identity).toEqual(expect.any(String))
	expect(relations.identity).toContain('sync_engine')
})

test('a registry query reads the sync ledger, including its results history', async () => {
	const { relations, schema } = app()
	type DM = DataModelFromSchemaDefinition<typeof schema>
	const querying = createQueryEngine({ schema, relations, cursor })
	const t = defineTestApp({ schema }).defineModules({}).createTest()
	await t.run(async (ctx) => {
		const id = await ctx.db.insert('sync_engine', {
			subject: 'alice',
			clientId: 'device',
			lastSeq: 1,
			updatedAt: 0,
			results: [{ seq: 1 }],
		})
		const page = await querying(managed<DM>(ctx.db)).sync_engine.paginate({
			numItems: 10,
			cursor: null,
		})
		// The ledger declares no public fields, so the registry projects only the id.
		expect(page.page).toEqual([{ _id: id }])
		const next = await querying(managed<DM>(ctx.db)).sync_engine.paginate({
			numItems: 10,
			cursor: page.continueCursor,
		})
		expect(next.page).toEqual([])
	})
})

test('neither ledger declaration declares any unless rc23Results is set', () => {
	const native = syncEngineTable().validator
	const kit = syncEngineKTable().table.validator
	expect(JSON.stringify(kit)).not.toContain('"any"')
	expect(JSON.stringify(native)).not.toContain('"any"')
	expect(JSON.stringify(kit.fields.results)).toContain('"resultJson"')
	expect(kit.fields.results.element.fields).toEqual(native.fields.results.element.fields)
	const { result, ...entry } = syncEngineTable({ rc23Results: true }).validator.fields.results
		.element.fields
	expect(result).toMatchObject({ kind: 'any', isOptional: 'optional' })
	expect(entry).toEqual(native.fields.results.element.fields)
})
