import { describe, expect, test } from 'vite-plus/test'
import { k } from '../src/k'
import {
	defineRelations,
	getRelationExecutor,
	getRelationMetadata,
	verifyRelations,
	type RelationRegistryIdentity,
	type RelationTables,
} from '../src/relations'
import { kTable, kVariantTable } from '../src/table'
import { defineTables, register } from './fixture-querying/bench-relations'

/** The untyped runtime helper surface: these registries use generated table names. */
interface RuntimeRegistry extends RelationRegistryIdentity {
	tables: Record<
		string,
		{
			// oxlint-disable-next-line anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- This runtime fixture deliberately bypasses compile-time selection guards. Schema recipes and runtime fixture adapters intentionally erase constructor-specific results; their callers validate or assert the result.
			paginationOpts(selection: object): unknown
			// oxlint-disable-next-line anti-slop/no-object-parameters, anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- This runtime fixture deliberately bypasses compile-time selection guards. Schema recipes and runtime fixture adapters intentionally erase constructor-specific results; their callers validate or assert the result.
			pageDto(selection: object, groups?: object): unknown
			// oxlint-disable-next-line anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- This runtime fixture deliberately bypasses compile-time selection guards. Schema recipes and runtime fixture adapters intentionally erase constructor-specific results; their callers validate or assert the result.
			filters(contract: object): unknown
		}
	>
}
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Generated table names require an erased runtime fixture adapter; public APIs remain precisely typed.
type RuntimeBuilder = Record<string, any>
// SAFETY: runtime registration is identical for generated names; only the static types are erased.
// oxlint-disable-next-line anti-slop/no-chained-type-assertions -- This test adapter deliberately exercises runtime guards independently of static declaration constraints.
const unchecked = defineRelations as unknown as (
	tables: RelationTables,
	declare: (r: RuntimeBuilder, branch: (table: string, tag: string) => RuntimeBuilder) => object,
) => RuntimeRegistry

/**
 * Counts DTO captures and native-table reads per table without changing either. v1 counted reads of
 * the stored Zod schema; v2 reads referenced immutable `k` schemas for field names when the
 * registry initializes, and materialises a table by reading its native table.
 */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- Schema recipes and runtime fixture adapters intentionally erase constructor-specific results; their callers validate or assert the result.
function observed(tables: Record<string, { dto: (includeId: true) => unknown; table: unknown }>) {
	const dto: Record<string, number> = {}
	const stored: Record<string, number> = {}
	for (const [name, table] of Object.entries(tables)) {
		dto[name] = 0
		stored[name] = 0
		const original = table.dto
		const native = table.table
		Reflect.set(table, 'dto', (includeId: true) => {
			dto[name]++
			return original(includeId)
		})
		Object.defineProperty(table, 'table', {
			get: () => {
				stored[name]++
				return native
			},
		})
	}
	const touched = (counts: Record<string, number>) =>
		Object.keys(counts).filter((name) => counts[name] > 0)
	return {
		dto: () => touched(dto),
		stored: () => touched(stored),
		counts: () => ({ dto: { ...dto }, stored: { ...stored } }),
	}
}

function chain() {
	const tables = Object.fromEntries(
		Array.from({ length: 12 }, (_, i) => {
			const table = kTable(
				`t${i}`,
				{ parentId: k.id(`t${Math.max(0, i - 1)}`), code: k.string() },
				{
					publicFields: ['parentId', 'code'],
				},
			)
			table.table.index('by_parentId', ['parentId'])
			return [`t${i}`, table]
		}),
	)
	const seen = observed(tables)
	const registry = unchecked(tables, (r) =>
		Object.fromEntries(
			Array.from({ length: 11 }, (_, i) => [
				`t${i + 1}`,
				{ parent: r.one[`t${i}`]({ from: r[`t${i + 1}`].parentId, to: r[`t${i}`]._id }) },
			]),
		),
	)
	return { registry, seen }
}

describe('lazy per-table registration', () => {
	test('registration materializes no table, and one table pays only for itself', () => {
		const { registry, seen } = chain()
		expect(seen.dto()).toEqual([])
		expect(seen.stored()).toEqual([])
		registry.tables.t5.paginationOpts({ code: true })
		expect(seen.dto()).toEqual(['t5'])
		expect(seen.stored()).toEqual(['t5'])
	})

	test('selected relations reach their targets; unselected edges stay unread', () => {
		const { registry, seen } = chain()
		registry.tables.t5.pageDto({ parent: true })
		// The edge needs t4's stored tier; the selected row schema needs its DTO.
		expect(seen.dto()).toEqual(['t4', 't5'])
		expect(seen.stored()).toEqual(['t4', 't5'])
		registry.tables.t8.paginationOpts({ parent: { code: true } })
		expect(seen.dto()).toEqual(['t4', 't5', 't7', 't8'])
	})

	test('each table materializes once, whichever path reaches it first', () => {
		const { registry, seen } = chain()
		registry.tables.t3.pageDto({ parent: true })
		registry.tables.t2.pageDto({})
		registry.tables.t3.paginationOpts({ parent: { code: true } })
		const before = seen.counts()
		expect(before.dto).toMatchObject({ t2: 1, t3: 1 })
		const executor = getRelationExecutor(registry)
		executor.project('t2', { _id: 't2:1', parentId: 't1:1', code: 'x' }, () => true)
		executor.select('t3', { parent: true })
		registry.tables.t2.paginationOpts({ code: true })
		void getRelationMetadata(registry).tables.t3
		// Later uses read no caller-owned source again.
		expect(seen.counts()).toEqual(before)
		expect(seen.dto()).toEqual(['t2', 't3'])
	})

	test('metadata snapshots, stream schema and executor reads are per table', () => {
		const { registry, seen } = chain()
		expect(getRelationMetadata(registry).tables.t6.indexes).toEqual([
			{ name: 'by_parentId', fields: ['parentId'] },
		])
		const stream = getRelationExecutor(registry).streamSchema.tables.t7
		expect(Object.getOwnPropertyDescriptor(stream, 'indexes')?.value).toHaveLength(1)
		expect(seen.dto()).toEqual(['t6', 't7'])
		expect(Object.hasOwn(getRelationMetadata(registry).tables, 't9')).toBe(true)
		expect(seen.dto()).toEqual(['t6', 't7'])
	})

	test('identity and verifyRelations materialize everything and agree with the eager form', () => {
		const lazy = chain()
		const touched = chain()
		touched.registry.tables.t11.pageDto({ parent: { parent: true } })
		getRelationExecutor(touched.registry).pagination('t3')
		expect(touched.registry.identity).toBe(lazy.registry.identity)
		expect(lazy.seen.dto()).toHaveLength(12)
		const verified = chain()
		verifyRelations(verified.registry)
		expect(verified.seen.dto()).toHaveLength(12)
		expect(verified.registry.identity).toBe(lazy.registry.identity)
		expect(() => verifyRelations({ identity: lazy.registry.identity, version: 1 })).toThrow(
			'Unknown relation registry',
		)
	})

	test('the benchmark registry registers without materializing any table', () => {
		const tables = defineTables()
		const seen = observed(tables.tables)
		const registry = register(tables)
		expect(seen.dto()).toEqual([])
		// v1 read the variant table's discriminator from its native union here; v2 reads it from
		// the k schema, so no native table is read at registration.
		expect(seen.stored()).toEqual([])
		registry.tables.tasks.paginationOpts({ status: true })
		expect(seen.dto()).toEqual(['tasks'])
	})
})

describe('deferred checks still throw no later than first use', () => {
	function invalid() {
		const good = kTable('good', { code: k.string() }, { publicFields: ['code'] })
		const bad = kTable(
			'bad',
			{ text: k.string().trim() },
			{
				publicFields: ['text'],
			},
		)
		return { good, bad }
	}

	test('a per-table error surfaces independently on every first-use path', () => {
		// oxlint-disable-next-line anti-slop/no-unknown-returns -- Schema recipes and runtime fixture adapters intentionally erase constructor-specific results; their callers validate or assert the result.
		const uses: ((registry: RuntimeRegistry) => unknown)[] = [
			(registry) => registry.tables.bad.pageDto({}),
			(registry) => registry.tables.bad.paginationOpts({}),
			(registry) => registry.tables.bad.filters({ native: {}, schema: k.object({}) }),
			(registry) => getRelationExecutor(registry).pagination('bad'),
			(registry) => getRelationExecutor(registry).select('bad', {}),
			(registry) => getRelationExecutor(registry).groups('bad', {}),
			(registry) => getRelationExecutor(registry).validateDocument('bad', {}),
			(registry) => getRelationExecutor(registry).project('bad', {}, () => true),
			(registry) => getRelationMetadata(registry).tables.bad,
			(registry) => getRelationExecutor(registry).streamSchema.tables.bad,
			(registry) => registry.identity,
			(registry) => verifyRelations(registry),
		]
		for (const use of uses) {
			const registry = unchecked(invalid(), () => ({}))
			expect(registry.tables.good.pageDto({})).toBeDefined()
			expect(() => use(registry)).toThrow(/DTOs only validate/)
		}
	})

	test('a failed table rethrows its cached error without capturing again', () => {
		const tables = invalid()
		const seen = observed(tables)
		const registry = unchecked(tables, () => ({}))
		const failures = [
			() => registry.tables.bad.pageDto({}),
			() => getRelationExecutor(registry).project('bad', {}, () => true),
			() => verifyRelations(registry),
		].map((use) => {
			try {
				use()
			} catch (error) {
				return error
			}
			return undefined
		})
		expect(String(failures[0])).toMatch(/DTOs only validate/)
		expect(failures[1]).toBe(failures[0])
		expect(failures[2]).toBe(failures[0])
		expect(seen.counts().dto.bad).toBe(1)
	})

	test('through relations validate their junction only when selected, and fully', () => {
		function junction(valid: boolean) {
			const a = kTable('a', { code: k.string() }, { publicFields: ['code'] })
			const b = kTable('b', { code: k.string() }, { publicFields: ['code'] })
			const links = kTable(
				'links',
				{ a: k.string(), b: k.string() },
				{
					publicFields: ['a'],
				},
			)
			if (!valid) Reflect.set(links, 'dto', () => k.object({ a: k.string().trim() }))
			links.table.index('by_a', ['a'])
			b.table.index('by_code', ['code'])
			const seen = observed({ a, b, links })
			const registry = unchecked({ a, b, links }, (r) => ({
				a: {
					bs: r.many.b({ from: r.a.code.through(r.links.a), to: r.b.code.through(r.links.b) }),
				},
			}))
			return { registry, seen }
		}
		const unselected = junction(true)
		unselected.registry.tables.a.paginationOpts({ code: true })
		expect(unselected.seen.stored()).toEqual(['a'])
		const selected = junction(true)
		selected.registry.tables.a.pageDto({ bs: true })
		expect(selected.seen.dto()).toEqual(['a', 'b', 'links'])
		const invalid = junction(false)
		expect(invalid.registry.tables.a.paginationOpts({ code: true })).toBeDefined()
		expect(() => invalid.registry.tables.a.pageDto({ bs: true })).toThrow(/DTOs only validate/)
	})

	test('an invalid edge throws when read, when the engine walks it, and on verification', () => {
		const owners = kTable('owners', { code: k.string() }, { publicFields: ['code'] })
		const children = kTable(
			'children',
			{ owner: k.string() },
			{
				publicFields: ['owner'],
			},
		)
		const registry = unchecked({ owners, children }, (r) => ({
			owners: { children: r.many.children({ from: r.owners.code, to: r.children.owner }) },
		}))
		expect(registry.tables.owners.paginationOpts({ code: true })).toBeDefined()
		expect(() => registry.tables.owners.pageDto({ children: true })).toThrow(/active index begins/)
		// The engine walks an edge when a filter names it.
		const engine = getRelationExecutor(registry).pagination('owners')
		expect(engine.parse({ numItems: 1, cursor: null, filters: { code: 'x' } })).toBeDefined()
		expect(() =>
			engine.parse({ numItems: 1, cursor: null, filters: { children: { some: {} } } }),
		).toThrow(/active index begins/)
		expect(() => getRelationMetadata(registry).declarations.owners.children).toThrow(
			/active index begins/,
		)
		expect(() => registry.identity).toThrow(/active index begins/)
		expect(() => verifyRelations(registry)).toThrow(/active index begins/)
		// A table with no indexes in the bundle names the likely cause: the declaring module is not imported.
		expect(() => verifyRelations(registry)).toThrow(
			/table "children" has no indexes registered in this bundle.*may not be imported/,
		)
	})

	test('an index error lists the indexes a table does have in the bundle', () => {
		const owners = kTable('owners', { code: k.string() }, { publicFields: ['code'] })
		const children = kTable('children', { owner: k.string(), other: k.string() })
		children.table.index('by_other', ['other'])
		const registry = unchecked({ owners, children }, (r) => ({
			owners: { children: r.many.children({ from: r.owners.code, to: r.children.owner }) },
		}))
		expect(() => verifyRelations(registry)).toThrow(
			/"children" has by_other\(other\) in this bundle/,
		)
	})

	test('an invalid edge target fails the edge without failing unrelated tables', () => {
		const { good, bad } = invalid()
		const owners = kTable('owners', { badId: k.id('bad') }, { publicFields: ['badId'] })
		bad.table.index('by_text', ['text'])
		const registry = unchecked({ good, bad, owners }, (r) => ({
			owners: { bad: r.one.bad({ from: r.owners.badId, to: r.bad._id }) },
		}))
		expect(registry.tables.owners.pageDto({})).toBeDefined()
		// The edge itself is valid; selecting it materializes the invalid target.
		expect(() => registry.tables.owners.pageDto({ bad: true })).toThrow(/DTOs only validate/)
		expect(registry.tables.good.pageDto({})).toBeDefined()
	})

	test('forTable checks throw on first use of the owning table; through checks on verification', () => {
		const a = kTable('a', { code: k.string() }, { publicFields: ['code'] })
		const b = kTable('b', { code: k.string() }, { publicFields: ['code'] })
		const links = kTable(
			'links',
			{ a: k.id('a'), b: k.number() },
			{
				publicFields: ['a'],
			},
		)
		const member = unchecked({ a, b, links }, (r) => {
			r.links.a.forTable('a')
			r.links.b.forTable('a')
			return {}
		})
		expect(member.tables.a.pageDto({})).toBeDefined()
		expect(() => member.tables.links.pageDto({})).toThrow('Invalid native ID member selection')
		const through = unchecked({ a, b, links }, (r) => {
			r.a.code.through(r.links.a)
			return {}
		})
		// Unused by any edge, it would otherwise never be read; identity and verification run it.
		expect(through.tables.a.pageDto({})).toBeDefined()
		expect(() => through.identity).toThrow('Invalid junction field or registry')
		expect(() => verifyRelations(through)).toThrow('Invalid junction field or registry')
	})

	test('structural errors defer to first use and remain failed', () => {
		const { good } = invalid()
		const other = kTable('other', { code: k.string() }, { publicFields: ['code'] })
		const cases: [RelationTables, Parameters<typeof unchecked>[1], RegExp | string][] = [
			[{ wrong: good }, () => ({}), 'Invalid relation table "wrong"'],
			[{ good }, () => ({ missing: {} }), 'Unknown source table "missing"'],
			[
				{ good, other },
				(r) => ({ good: { code: r.one.other({ from: r.good._id, to: r.other._id }) } }),
				'Relation name collision "code"',
			],
			[
				{ good, other },
				(r) => ({ other: { x: r.one.other({ from: r.good._id, to: r.other._id }) } }),
				'Relation source bucket mismatch',
			],
			[
				{ good, other },
				(r) => ({ good: { x: r.one.other({ from: r.good._id, to: r.good._id }) } }),
				'Wrong relation target table',
			],
			[
				{ good, other },
				(r) => ({
					good: { x: r.one.other({ from: r.good._id, to: r.other.code.through(r.good.code) }) },
				}),
				'Both relation legs must use through',
			],
			[{ good }, (_, branch) => (branch('good', 'x'), {}), 'Unknown variant scope "good.x"'],
			[
				{ good, other },
				(r) => (r.good.code.forTable('nowhere'), {}),
				'Native ID member table is not registered',
			],
		]
		for (const [tables, declare, error] of cases) {
			let registry!: RuntimeRegistry
			expect(() => {
				registry = unchecked(tables, declare)
			}).not.toThrow()
			for (const use of [
				() => registry.tables,
				() => registry.version,
				() => getRelationExecutor(registry),
				() => getRelationMetadata(registry),
				() => verifyRelations(registry),
			])
				expect(use).toThrow(error)
			expect(() => verifyRelations(unchecked(tables, declare))).toThrow(error)
		}
		// v1 rejected a native-table accessor at registration. A v2 kTable's `table` is itself a
		// memoised accessor, so registration accepts it and reads it only on the table's first use.
		let reads = 0
		const accessor = new Proxy(kTable('good', { code: k.string() }, { publicFields: ['code'] }), {
			get(target, key) {
				if (key === 'table') reads++
				// oxlint-disable-next-line anti-slop/no-reflect-get -- The observer forwards every member with the table as receiver.
				return Reflect.get(target, key, target)
			},
		})
		const registry = unchecked({ good: accessor }, () => ({}))
		expect(reads).toBe(0)
		registry.tables.good.pageDto({})
		expect(reads).toBe(1)
	})

	// v1's 'completing a stored-tier table inspects its stored schema again first' re-ran the Zod
	// accessor preflight; k records are immutable, so that re-inspection no longer exists.
	test('variant references come from the preflighted native union without materializing it', () => {
		const owners = kTable('owners', { code: k.string() }, { publicFields: ['code'] })
		const payments = kVariantTable(
			'payments',
			k.discriminatedUnion('type', [
				k.object({ type: k.literal('card'), ownerId: k.string(), extra: k.string() }),
				k.object({ type: k.literal('wire'), ownerId: k.string(), extra: k.number() }),
			]),
			{
				discriminator: 'type',
				variants: { card: { publicFields: ['ownerId'] }, wire: { publicFields: ['ownerId'] } },
			},
		)
		payments.table.index('by_type_ownerId', ['type', 'ownerId'])
		let common: string[] = []
		let card: string[] = []
		const seen = observed({ owners, payments })
		const registry = unchecked({ owners, payments }, (r, branch) => {
			common = Object.keys(r.payments).sort()
			card = Object.keys(branch('payments', 'card')).sort()
			return {
				owners: {
					card: r.many.payments({ from: r.owners.code, to: branch('payments', 'card').ownerId }),
				},
			}
		})
		expect(seen.dto()).toEqual([])
		expect(common).toEqual([])
		void registry.tables
		// Incompatible same-named fields are not common, exactly as after normalization.
		expect(common).toEqual(expect.arrayContaining(['_creationTime', '_id', 'ownerId', 'type']))
		expect(common).not.toContain('extra')
		expect(card).toEqual(
			expect.arrayContaining(['_creationTime', '_id', 'extra', 'ownerId', 'type']),
		)
		const materialized = getRelationMetadata(registry).tables.payments.fields
		expect(Object.keys(materialized).sort()).toEqual(common)
		expect(registry.tables.owners.pageDto({ card: true })).toBeDefined()
		expect(seen.dto()).toEqual(['owners', 'payments'])
	})
})
