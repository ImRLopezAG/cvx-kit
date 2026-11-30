import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { createSync, type SyncPageFrame } from '../src/sync'
import { writeApi } from './fixture-sync/writes'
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
	const frame = page.toArray[0]
	const previewBudget: number | undefined = frame?.page[0]?.budget
	// @ts-expect-error A derived frame has no continuation string.
	const uncheckedCursor: string = frame!.continueCursor
	// @ts-expect-error A derived frame cannot assert dataset exhaustion.
	const uncheckedDone: boolean = frame!.isDone
	let result:
		| SyncPageFrame<FunctionReturnType<typeof api.projects.page>['page'][number]>
		| undefined
	if (frame?.derived) {
		const cursor: null = frame.continueCursor
		const coverage: 'complete' | 'partial' = frame.coverage
		void cursor
		void coverage
	} else if (frame) {
		result = frame
		const cursor: string = frame.continueCursor
		void cursor
	}
	void uncheckedCursor
	void uncheckedDone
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

export function writeConsumer(
	sync: ReturnType<typeof createSync>,
	id: FunctionArgs<typeof api.projects.byId>['id'],
) {
	const list = sync.list(api.projects.list, { status: 'active' })
	const page = sync.paginated(api.projects.page, { status: 'active' })
	const result: Promise<string> = sync.mutation(
		writeApi.writes.rename,
		{ id, name: 'new' },
		{
			optimistic: (edit) => {
				edit.patch(list, id, { name: 'new' })
				edit.patch(page, id, { budget: 12 })
				// @ts-expect-error page item fields come from its query reference
				edit.patch(page, id, { budget: 'wrong' })
				// @ts-expect-error list item fields come from its query reference
				edit.patch(list, id, { missing: 1 })
			},
		},
	)
	// @ts-expect-error mutation args are required
	void sync.mutation(writeApi.writes.rename)
	// @ts-expect-error wrong argument type
	void sync.mutation(writeApi.writes.rename, { id, name: 1 })
	// @ts-expect-error query references are not mutation references
	void sync.mutation(api.projects.list, { status: 'active' })
	return result
}

export function declaredWriteConsumer(
	sync: ReturnType<typeof createSync>,
	id: FunctionArgs<typeof api.projects.byId>['id'],
) {
	// The registered constructor transport envelope is supplied by sync, never by the screen.
	type Writes = import('convex/server').ApiFromModules<{
		writes: typeof import('./fixture-sync/writes')
	}>
	const rename = importRef<Writes['writes']['renameOwned']>('writes:renameOwned')
	const result = sync.mutation(rename, { id: 'sync:local:pending', name: 'new' })
	// @ts-expect-error wrong declared field type
	void sync.mutation(rename, { id, name: 42 })
	// @ts-expect-error receipt envelope is not public caller input
	void sync.mutation(rename, { id, name: 'new', _sync: { key: 'bad', issuedAt: 0 } })
	return result
}
function importRef<R extends import('convex/server').FunctionReference<'mutation'>>(
	name: string,
): R {
	// SAFETY: typed fixture names the exported native constructor above; no runtime use.
	return makeFunctionReference(name) as R
}

export function useReactReads(
	sync: ReturnType<typeof createSync>,
	id: FunctionArgs<typeof api.projects.byId>['id'],
) {
	const one = useLiveQuery(sync.one(api.projects.byId, { id }))
	const list = useLiveQuery(sync.list(api.projects.list, { status: 'active' }))
	const page = useLiveQuery(sync.paginated(api.projects.page, { status: 'active' }))
	const grid = useLiveQuery(sync.grid(api.projects.page, { status: 'active' }).collection)
	return { one, list, page, grid }
}
