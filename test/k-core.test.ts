import { v } from 'convex/values'
import type { GenericValidator, ValidatorJSON } from 'convex/values'
import { describe, expect, it } from 'vitest'
import { k } from '../src/k/index'
import type { KType } from '../src/k/types'

function nativeJson(validator: GenericValidator): string {
	// SAFETY: Convex validators expose the json getter at runtime; declarations mark it internal.
	return JSON.stringify((validator as GenericValidator & { readonly json: ValidatorJSON }).json)
}

function expectNative(schema: KType, expected: GenericValidator) {
	expect(nativeJson(schema.validator)).toBe(nativeJson(expected))
	expect(schema.validator.isOptional).toBe(expected.isOptional)
}

describe('k chain records', () => {
	it('leaves a shared base unchanged when chaining from it', () => {
		const base = k.string()
		const min = base.min(1)
		const max = base.max(5)
		expect(base.prev).toBeNull()
		expect(base.op).toBe('string')
		expect(min.prev).toBe(base)
		expect(min.op).toBe('min')
		expect(min.arg).toBe(1)
		expect(max.prev).toBe(base)
		expect(max.arg).toBe(5)
		expect(min).not.toBe(base)
		expectNative(base, v.string())
		expectNative(min, v.string())
		expectNative(max, v.string())
	})

	it('does not build the native validator until it is read, then memoises it', () => {
		const schema = k.object({ name: k.string().min(1), tags: k.array(k.string()) })
		expect(schema.native).toBeUndefined()
		const first = schema.validator
		expect(schema.native).toBe(first)
		expect(schema.validator).toBe(first)
	})

	it('shares immutable argument-less roots and their native validator', () => {
		expect(k.string()).toBe(k.string())
		expect(k.int()).not.toBe(k.number())
		const a = k.string().min(1)
		const b = k.string().max(2)
		expect(a.prev).toBe(b.prev)
		expect(a.validator).toBe(b.validator)
		expect(a.validator).toBe(k.string().validator)
		expect(k.string().optional().validator).not.toBe(k.string().validator)
	})
})

describe('k native validators', () => {
	it('builds nullable as union(inner, null), matching v.nullable', () => {
		expectNative(k.string().nullable(), v.nullable(v.string()))
		expectNative(
			k.object({ a: k.number().nullable() }),
			v.object({ a: v.union(v.number(), v.null()) }),
		)
		expectNative(k.string().nullable().optional(), v.optional(v.nullable(v.string())))
		expectNative(k.string().optional().nullable(), v.optional(v.nullable(v.string())))
	})

	it('builds nested objects and reuses field schemas without mutating them', () => {
		const name = k.string().trim().min(1)
		const address = k.object({ city: name, zip: k.string().optional() })
		const user = k.object({
			name,
			address,
			previous: k.array(address).optional(),
			owner: k.id('users'),
			role: k.enum(['admin', 'member']).default('member'),
			deletedAt: k.number().nullable(),
		})
		const addressNative = v.object({ city: v.string(), zip: v.optional(v.string()) })
		expectNative(
			user,
			v.object({
				name: v.string(),
				address: addressNative,
				previous: v.optional(v.array(addressNative)),
				owner: v.id('users'),
				role: v.optional(v.union(v.literal('admin'), v.literal('member'))),
				deletedAt: v.nullable(v.number()),
			}),
		)
		expect(name.op).toBe('min')
		expect(name.prev?.op).toBe('trim')
		expect(address.validator).toBe(address.validator)
	})
})
