/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-object-parameters -- Native page envelopes and scalar order values are checked before predicting a range. */
import { compareValues, jsonToConvex, type Value } from 'convex/values'
import { deriveCoverage, type CoverageDefinition } from '../querying/shared/coverage'
import type { DefaultFunctionArgs } from 'convex/server'

type Candidate = Record<string, Value>
type RangeFrame = {
	page: readonly object[]
	derived?: boolean
	isDone?: boolean
	pageStatus?: string
}
/** Only a complete loaded range with decidable filter and index position admits a speculative insert. */
export function browseInsertion(
	definition: CoverageDefinition,
	args: DefaultFunctionArgs,
	frame: RangeFrame,
	candidate: Candidate,
): { row: Candidate; index: number } | undefined {
	if (
		!definition.table ||
		!definition.indexFields ||
		frame.derived ||
		frame.pageStatus === 'SplitRequired'
	)
		return
	if (browseMatches(definition, args, candidate) !== true) return
	const row = Object.fromEntries(
		Object.entries(candidate).filter(
			([name]) => name === '_sync' || definition.projection.includes(name),
		),
	)
	const fields = definition.indexFields
	const compare = (existing: object) => {
		// SAFETY: browseQuery returns the scalar public row projection.
		const other = existing as Candidate
		for (const field of fields) {
			if (!(field in row) || !(field in other)) return
			const order = compareValues(row[field], other[field])
			if (order) return definition.order === 'desc' ? -order : order
		}
		return 0
	}
	const root =
		args.paginationOpts instanceof Object &&
		'cursor' in args.paginationOpts &&
		args.paginationOpts.cursor === null
	if (!frame.page.length) return root && frame.isDone ? { row, index: 0 } : undefined
	const first = compare(frame.page[0]),
		last = compare(frame.page[frame.page.length - 1])
	if (!root && (first === undefined || first <= 0)) return
	if (!frame.isDone && (last === undefined || last >= 0)) return
	let index = frame.page.length
	for (let i = 0; i < frame.page.length; i++) {
		const order = compare(frame.page[i])
		if (order === undefined) return
		if (order < 0) {
			index = i
			break
		}
	}
	return { row, index }
}

/** Fixed server constraints and caller filters both constrain predicted membership. */
export function browseMatches(
	definition: CoverageDefinition,
	args: DefaultFunctionArgs,
	row: Candidate,
): boolean | undefined {
	const filters = [args.filters, definition.constraints ? jsonToConvex(definition.constraints) : {}]
	let known = true
	for (const filter of filters) {
		const result = deriveCoverage(definition, {}, filter, [row], true)
		if (result?.rows.length === 0) return false
		if (!result) known = false
	}
	return known ? true : undefined
}
