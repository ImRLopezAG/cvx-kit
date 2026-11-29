import { createSync } from '../src/sync'
import { api } from './fixture-sync/functions'
import type { FunctionArgs, FunctionReturnType } from 'convex/server'

export function consumer(
	sync: ReturnType<typeof createSync>,
	id: FunctionArgs<typeof api.projects.byId>['id'],
) {
	const detail = sync.one(api.projects.byId, { id }, { persist: false })
	const release = detail.utils.retain()
	release()
	const data: FunctionReturnType<typeof api.projects.byId> | undefined = detail.toArray[0]
	const list = sync.list(api.projects.list, { status: 'active' })
	const rows: FunctionReturnType<typeof api.projects.list> = list.toArray
	const page = sync.paginated(api.projects.page, { status: 'active' }, { pageSize: 25 })
	const result: FunctionReturnType<typeof api.projects.page> | undefined = page.toArray[0]
	const previewBudget: number | undefined = page.utils.getPreview()?.rows[0]?.budget
	void previewBudget
	const grid = sync.grid(api.projects.page, { status: 'active' })
	const gridBudget: number | undefined = grid.getFrame()?.page[0]?.budget
	grid.setAnchor(id)
	sync.getStats()
	void sync.retryInvalidations()
	// @ts-expect-error Grid arguments are required directly.
	sync.grid(api.projects.page)
	// @ts-expect-error The native status union is preserved.
	sync.grid(api.projects.page, { status: 'invalid' })
	sync.grid(api.projects.page, {
		status: 'active',
		// @ts-expect-error The grid owns paginationOpts.
		paginationOpts: { cursor: null, numItems: 3 },
	})
	void gridBudget
	sync.list(api.projects.names, {}, { getKey: (row) => row.ref })
	sync.one(api.projects.summary, {})
	// @ts-expect-error The actual query requires its argument.
	sync.one(api.projects.byId, {})
	// @ts-expect-error The native status union survives the reference.
	sync.list(api.projects.list, { status: 'unknown' })
	// @ts-expect-error Projected lists need an explicit key.
	sync.list(api.projects.names, {})
	// @ts-expect-error Lists cannot be read as a singleton.
	sync.one(api.projects.list, { status: 'active' })
	// @ts-expect-error Pages cannot be read as a singleton.
	sync.one(api.projects.page, { status: 'active', paginationOpts: { cursor: null, numItems: 2 } })
	sync.paginated(api.projects.page, {
		status: 'active',
		// @ts-expect-error The module owns pagination options.
		paginationOpts: { cursor: null, numItems: 10 },
	})
	sync.one(api.projects.summary)
	sync.one(api.projects.summary, {})
	// @ts-expect-error Required args cannot be omitted.
	sync.one(api.projects.byId)
	// @ts-expect-error Required args cannot be omitted.
	sync.list(api.projects.list)
	// @ts-expect-error Required page args cannot be omitted.
	sync.paginated(api.projects.page)
	// @ts-expect-error Wrong page args.
	sync.paginated(api.projects.page, { status: 'invalid' })
	// @ts-expect-error Paginated results cannot be read as a list.
	sync.list(api.projects.page, { status: 'active', paginationOpts: { cursor: null, numItems: 2 } })
	// @ts-expect-error Singleton references do not provide page envelopes.
	sync.paginated(api.projects.summary)
	// @ts-expect-error List references do not provide page envelopes.
	sync.paginated(api.projects.list, { status: 'active' })
	// @ts-expect-error Singleton references do not provide a grid.
	sync.grid(api.projects.summary)
	// @ts-expect-error List references do not provide a grid.
	sync.grid(api.projects.list, { status: 'active' })
	// @ts-expect-error The old curried singleton form is gone.
	sync.one(api.projects.summary)({})
	// @ts-expect-error Exact pages no longer expose a page factory.
	sync.paginated(api.projects.page, { status: 'active' }).page({ status: 'active' })
	// @ts-expect-error There is no page alias.
	sync.page(api.projects.page, { status: 'active' })
	return { data, rows, result }
}

// A structural handwritten map cannot assert coverage eligibility.
export function manifestBoundary(client: Parameters<typeof createSync>[0]['client']) {
	const manifest = {
		unowned: {
			format: 1,
			fingerprint: 'x',
			eligibility: 'coverage',
			fields: {},
			projection: [],
			order: 'asc',
		},
	} as const
	// @ts-expect-error coverage metadata must pass the explicit generated-manifest trust boundary
	return createSync({ client, scope: 'viewer', manifest })
}
