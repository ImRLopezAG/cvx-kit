import { v } from 'convex/values'
import { Effect } from 'effect'
import { kCustomQuery } from 'cvx-kit/registration'
import { effectApiBuilder } from 'cvx-kit/effect'
import { internalMutation, mutation, query, queryGeneric } from './_generated/server'
import { documents, pick, projectSummary, querying, toPublicDto, toRowDto } from './rows'

const Row = v.object({ name: v.string() })
const Rows = v.array(Row)
const ById = { id: v.id('rows') }
const authedQuery = kCustomQuery(query, { args: {}, input: async () => ({}) })
const effectQuery = effectApiBuilder(queryGeneric, { services: () => Effect.void })
const extras = { kind: 'row' }
const cache = new Map()

// Flagged: a document or a spread reaches `returns` unprojected.
export const direct = query({ args: ById, returns: Row, handler: (ctx, { id }) => ctx.db.get(id) })

export const spread = query({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => {
		const row = await ctx.db.get(id)
		if (!row) return null
		return { ...row, label: row.name }
	},
})

export const first = query({
	args: ById,
	returns: Row,
	handler: async (ctx) => {
		const row = await ctx.db
			.query('rows')
			.withIndex('by_name', (q) => q.eq('name', 'a'))
			.first()
		return row
	},
})

export const unique = query({
	args: ById,
	returns: Row,
	handler: async (ctx) => await ctx.db.query('rows').withIndex('by_name').unique(),
})

export const collected = query({
	args: ById,
	returns: Rows,
	handler: (ctx) => ctx.db.query('rows').collect(),
})

export const taken = query({
	args: ById,
	returns: Rows,
	handler: (ctx) => ctx.db.query('rows').take(10),
})

export const paged = query({
	args: ById,
	returns: Rows,
	handler: (ctx, args) => ctx.db.query('rows').paginate(args.paginationOpts),
})

export const assigned = mutation({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => Object.assign({}, await ctx.db.get(id), { label: 'x' }),
})

export const filtered = query({
	args: ById,
	returns: Rows,
	handler: async (ctx) => (await ctx.db.query('rows').collect()).filter((row) => row.name),
})

export const mapped = query({
	args: ById,
	returns: Rows,
	handler: async (ctx) => {
		const rows = await ctx.db.query('rows').collect()
		return rows.map((row) => ({ ...row, label: row.name }))
	},
})

export const conditional = query({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => {
		const row = await ctx.db.get(id)
		return row ? row : null
	},
})

export const destructuredDb = internalMutation({
	args: ById,
	returns: Row,
	handler: ({ db }, { id }) => db.get(id),
})

export const custom = authedQuery({
	args: ById,
	returns: Row,
	async handler(ctx, { id }) {
		return { ...(await ctx.db.get(id)), viewer: ctx.viewer }
	},
})

async function readRow(ctx, { id }) {
	return ctx.db.get(id)
}

export const named = query({ args: ById, returns: Row, handler: readRow })

export const getterReturns = query({
	args: ById,
	get returns() {
		return Row
	},
	handler: (ctx, { id }) => ctx.db.get(id),
})

export const effectPromise = effectQuery({
	args: ById,
	returns: Row,
	handler: (ctx, { id }) => Effect.promise(() => ctx.db.get(id)),
})

export const effectGen = effectQuery({
	args: ById,
	returns: Row,
	handler: (ctx, { id }) =>
		Effect.gen(function* () {
			const row = yield* Effect.promise(() => ctx.db.get(id))
			return row
		}),
})

export const effectFn = effectQuery({
	args: ById,
	returns: Row,
	handler: Effect.fn(function* (ctx, { id }) {
		const row = yield* Effect.promise(() => ctx.db.get(id))
		return { ...row }
	}),
})

// Not flagged: explicit fields, projections, or nothing declared to be too wide for.
export const explicit = query({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => {
		const row = await ctx.db.get(id)
		if (!row) throw new Error('missing')
		return { name: row.name }
	},
})

export const projected = query({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => toPublicDto(await ctx.db.get(id)),
})

export const projectedMember = query({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => documents.toPublicDto(await ctx.db.get(id)),
})

export const projectedSpreads = query({
	args: ById,
	returns: Row,
	handler: async (ctx, { id }) => {
		const row = await ctx.db.get(id)
		if (row.name === 'a') return { ...toPublicDto(row), score: 1 }
		if (row.name === 'b') return { ...pick(row, ['name']) }
		if (row.name === 'c') return { ...projectSummary(row) }
		return { ...toRowDto(row), ...extras }
	},
})

export const literalSpread = query({
	args: ById,
	returns: Row,
	handler: (_ctx, { id }) => ({ ...(id && { kind: 'row' }), name: 'a' }),
})

export const mappedProjection = query({
	args: ById,
	returns: Rows,
	handler: async (ctx) => {
		const rows = await ctx.db.query('rows').collect()
		if (rows.length > 1) return rows.map(toPublicDto)
		return rows.map((row) => ({ name: row.name }))
	},
})

export const anyReturns = query({
	args: ById,
	get returns() { return v.any() },
	handler: (ctx, { id }) => ctx.db.get(id),
})

export const noReturns = query({ args: ById, handler: (ctx, { id }) => ctx.db.get(id) })

export const otherGet = query({ args: ById, returns: Row, handler: (_ctx, { id }) => cache.get(id) })

export const passedArgs = mutation({ args: ById, returns: Row, handler: (_ctx, args) => args })

// Not flagged (false negative): a document nested under an explicit property.
export const nested = query({
	args: ById,
	get returns() { return v.object({ row: Row }) },
	handler: async (ctx, { id }) => ({ row: await ctx.db.get(id) }),
})

// Not flagged: the kit's querying engine projects its pages.
export const engine = query({
	args: ById,
	returns: Rows,
	handler: (ctx, args) => querying(ctx).rows.include({ finance: 'required' }).paginate(args),
})

// Flagged: a query held in a local constant.
export const heldQuery = query({
	args: ById,
	returns: Rows,
	handler: async (ctx) => {
		const rows = ctx.db.query('rows').withIndex('by_name')
		return rows.collect()
	},
})
