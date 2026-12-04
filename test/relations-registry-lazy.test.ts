import { defineSchema, queryGeneric } from 'convex/server'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { expect, test } from 'vite-plus/test'
import { k } from '../src/k'
import { kCustomQuery, type KArgs } from '../src/registration'
import { defineRelations, verifyRelations, withFieldGroups } from '../src/relations'
import { kTable, kVariantTable } from '../src/table'
import { pendingRelations } from '../src/table-relations'

const query = kCustomQuery(queryGeneric, NoOp)
function fixture() {
	const items = kTable('items', { name: k.string() })
	let calls = 0
	const registry = defineRelations({ items }, () => {
		calls++
		return {}
	})
	return { items, registry, calls: () => calls }
}

test('declaration defers its callback and keeps the registry identity and property set', () => {
	const { registry, calls } = fixture()
	const keys = new WeakMap([[registry, 'owned']])
	expect(calls()).toBe(0)
	expect(Object.keys(registry)).toEqual(['identity', 'version', 'tables'])
	expect(Object.isFrozen(registry)).toBe(true)
	registry.tables.items.pageDto({})
	verifyRelations(registry)
	expect(keys.get(registry)).toBe('owned')
	expect(calls()).toBe(1)
	expect(Object.keys(registry.tables)).toEqual(['items'])
})

test('a callback failure is cached across all registry uses', () => {
	const items = kTable('items', { name: k.string() })
	const failure = new Error('declaration failed')
	let calls = 0
	const registry = defineRelations({ items }, () => {
		calls++
		throw failure
	})
	expect(calls).toBe(0)
	for (const use of [
		() => registry.tables,
		() => registry.identity,
		() => registry.version,
		() => verifyRelations(registry),
	]) {
		expect(use).toThrow(failure)
	}
	expect(calls).toBe(1)
})

test.each(['eager', 'args getter', 'returns getter'] as const)(
	'function validators force declaration on %s use',
	(path) => {
		const items = kTable('items', { name: k.string() })
		const registry = defineRelations({ items }, () => {
			throw new Error('bad relations')
		})
		if (path === 'eager') {
			expect(() =>
				query({ args: { page: registry.tables.items.paginationOpts({}) }, handler: () => null }),
			).toThrow('bad relations')
		} else {
			const fn = query({
				get args(): KArgs {
					return path === 'args getter' ? { page: registry.tables.items.paginationOpts({}) } : {}
				},
				get returns() {
					return path === 'returns getter' ? registry.tables.items.pageDto({}) : k.null()
				},
				handler: () => null,
			})
			// SAFETY: native registration attaches these deployment metadata exporters at runtime.
			const native = fn as typeof fn & { exportArgs(): string; exportReturns(): string }
			const use = () => (path === 'args getter' ? native.exportArgs() : native.exportReturns())
			expect(use).toThrow('bad relations')
			expect(use).toThrow('bad relations')
		}
	},
)

test('schema table reads initialize both registries sharing a table exactly once', () => {
	const { items, registry, calls } = fixture()
	let second = 0
	const other = defineRelations({ items }, () => {
		second++
		return {}
	})
	expect(calls()).toBe(0)
	expect(second).toBe(0)
	defineSchema({ items: items.table })
	defineSchema({ items: items.table })
	expect(calls()).toBe(1)
	expect(second).toBe(1)
	verifyRelations(registry)
	verifyRelations(other)
})

test.each(['object', 'variant', 'groups'] as const)(
	'schema catches declaration errors through %s tables',
	(kind) => {
		const plain = kTable('items', { name: k.string() })
		const items =
			kind === 'variant'
				? kVariantTable(
						'items',
						k.discriminatedUnion('kind', [k.object({ kind: k.literal('a'), name: k.string() })]),
						{ discriminator: 'kind', variants: { a: { publicFields: ['name'] } } },
					)
				: kind === 'groups'
					? withFieldGroups(plain, { detail: ['name'] })
					: plain
		const registry = defineRelations({ items }, () => {
			throw new Error('bad schema relations')
		})
		expect(() => defineSchema({ items: items.table })).toThrow('bad schema relations')
		expect(() => defineSchema({ items: items.table })).toThrow('bad schema relations')
		expect(() => registry.tables).toThrow('bad schema relations')
	},
)

test('a registry absent from the schema still fails on its own first use', () => {
	const unrelated = kTable('unrelated', { name: k.string() })
	const items = kTable('items', { name: k.string() })
	const registry = defineRelations({ items }, () => {
		throw new Error('unused registry')
	})
	defineSchema({ unrelated: unrelated.table })
	expect(() => registry.tables.items.pageDto({})).toThrow('unused registry')
})

test('a declaration may read its own native table without running twice', () => {
	const items = kTable('items', { name: k.string() })
	let calls = 0
	const registry = defineRelations({ items }, () => {
		calls++
		void items.table
		return {}
	})
	verifyRelations(registry)
	expect(calls).toBe(1)
})

test('a registry read from inside its own callback fails for good, even when the callback catches it', () => {
	const items = kTable('items', { name: k.string() })
	let calls = 0
	const registry = defineRelations({ items }, () => {
		calls++
		try {
			void registry.version
		} catch {
			// The callback hides the failure; the registry must still report it.
		}
		return {}
	})
	const message = 'A relation registry cannot be read while it is declared'
	expect(() => registry.version).toThrow(message)
	expect(() => verifyRelations(registry)).toThrow(message)
	expect(() => items.table).toThrow(message)
	expect(calls).toBe(1)
})

test('a callback that reads another table initializes that table’s registries', () => {
	const items = kTable('items', { name: k.string() })
	const other = kTable('other', { name: k.string() })
	const failure = new Error('other registry failed')
	let otherCalls = 0
	defineRelations({ other }, () => {
		otherCalls++
		throw failure
	})
	const registry = defineRelations({ items }, () => {
		void other.table
		return {}
	})
	expect(() => registry.version).toThrow(failure)
	expect(otherCalls).toBe(1)
})

test('a built registry leaves its tables and a failed one stays', () => {
	const items = kTable('items', { name: k.string() })
	let built = 0
	for (let index = 0; index < 3; index++)
		verifyRelations(
			defineRelations({ items }, () => {
				built++
				return {}
			}),
		)
	let failed = 0
	defineRelations({ items }, () => {
		failed++
		throw new Error('still pending')
	})
	expect(() => items.table).toThrow('still pending')
	expect(() => items.table).toThrow('still pending')
	expect(built).toBe(3)
	expect(failed).toBe(1)
	expect(pendingRelations.get(items)).toHaveLength(1)
})
