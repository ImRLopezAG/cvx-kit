import { queryGeneric } from 'convex/server'
import { NoOp } from 'convex-helpers/server/customFunctions'
import { v } from 'convex/values'
import { defineFilterContract } from '../../src/filters'
import { kCustomQuery } from '../../src/registration'
const contract = defineFilterContract({ status: v.string() })
export const arbitrary = kCustomQuery(
	queryGeneric,
	NoOp,
)({
	args: { filters: contract.schema },
	handler: (_ctx, args) => args.filters,
})
