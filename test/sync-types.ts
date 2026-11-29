import { createSync } from '../src/sync'
import { api } from './fixture-sync/functions'
import type { FunctionArgs, FunctionReturnType } from 'convex/server'

export function consumer(
	sync: ReturnType<typeof createSync>,
	id: FunctionArgs<typeof api.projects.byId>['id'],
) {
	const detail = sync.one(api.projects.byId)({ id })
	const data: FunctionReturnType<typeof api.projects.byId> | undefined = detail.toArray[0]
	const list = sync.list(api.projects.list)({ status: 'active' })
	const rows: FunctionReturnType<typeof api.projects.list> = list.toArray
	const page = sync.paginated(api.projects.page, { pageSize: 25 }).page({ status: 'active' })
	const result: FunctionReturnType<typeof api.projects.page> | undefined = page.toArray[0]
	const grid = sync.paginated(api.projects.page).grid({ status: 'active' })
	const gridBudget: number | undefined = grid.getFrame()?.page[0]?.budget
	grid.setAnchor(id)
	// @ts-expect-error Grid arguments are required directly.
	sync.paginated(api.projects.page).grid()
	// @ts-expect-error The native status union is preserved.
	sync.paginated(api.projects.page).grid({ status: 'invalid' })
	sync.paginated(api.projects.page).grid({
		status: 'active',
		// @ts-expect-error The grid owns paginationOpts.
		paginationOpts: { cursor: null, numItems: 3 },
	})
	void gridBudget
	sync.list(api.projects.names, { getKey: (row) => row.ref })({})
	sync.one(api.projects.summary)({})
	// @ts-expect-error The actual query requires its argument.
	sync.one(api.projects.byId)({})
	// @ts-expect-error The native status union survives the reference.
	sync.list(api.projects.list)({ status: 'unknown' })
	// @ts-expect-error Projected lists need an explicit key.
	sync.list(api.projects.names)
	// @ts-expect-error Lists cannot be read as a singleton.
	sync.one(api.projects.list)
	// @ts-expect-error Pages cannot be read as a singleton.
	sync.one(api.projects.page)
	sync.paginated(api.projects.page).page({
		status: 'active',
		// @ts-expect-error The module owns pagination options.
		paginationOpts: { cursor: null, numItems: 10 },
	})
	return { data, rows, result }
}
