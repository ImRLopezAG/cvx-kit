import { SyncError } from './errors'
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- Native page results and cursor errors are parsed at this boundary. */
import type { DefaultFunctionArgs } from 'convex/server'
import { convexToJson, type Value } from 'convex/values'
export type SavedPages<R> = {
	version: 2
	pages: {
		cursor: string | null
		endCursor?: string
		rows: R[]
		continueCursor: string
		isDone: boolean
	}[]
}
type Result<R> = {
	page: R[]
	continueCursor: string
	isDone: boolean
	splitCursor?: string | null
	pageStatus?: string | null
	completeness?: string
}
type Page<R> = {
	cursor: string | null
	endCursor?: string
	result?: Result<R>
	release(): void
	split?: [Page<R>, Page<R>]
	active: boolean
	revision: number
	accept(value: unknown): void
}
let paginationId = 0
/** Cursor subscriptions mirror Convex's split protocol; completed bounded pages retain their boundary. */
export function cursorPages<R extends object>(config: {
	id?: number
	size: number
	key(row: R): string | number
	subscribe(
		args: DefaultFunctionArgs,
		receive: (value: unknown) => void,
		error: (cause: unknown) => void,
	): () => void
	publish(rows: R[], saved: SavedPages<R> | undefined, hasMore: boolean): void
	fail(cause: unknown): void
	reset?(): void
	maxBytes: number
}) {
	let id = config.id ?? ++paginationId,
		pages: Page<R>[] = [],
		wanted = 1,
		stopped = false,
		restoring = false,
		invalidated = false,
		hydrating = false,
		restoredMore = false,
		loading: ReturnType<typeof pending> | undefined
	// Limit first answers during restore, while retaining answered live watchers.
	const restoreConcurrency = 16
	let waiting: Page<R>[] = [],
		admitting = false
	let restoredSnapshot: SavedPages<R> | undefined
	let rebind = false
	const unconfirmed = new Set<Page<R>>()
	const input = (page: Page<R>): DefaultFunctionArgs => {
		const paginationOpts: DefaultFunctionArgs = { numItems: config.size, cursor: page.cursor, id }
		if (page.endCursor !== undefined) paginationOpts.endCursor = page.endCursor
		return { paginationOpts }
	}
	function snapshot(): SavedPages<R> {
		return {
			version: 2,
			pages: pages
				.filter((p) => p.result)
				.map((p) => {
					const saved: SavedPages<R>['pages'][number] = {
						cursor: p.cursor,
						rows: p.result!.page,
						continueCursor: p.result!.continueCursor,
						isDone: p.result!.isDone,
					}
					if (p.endCursor !== undefined) saved.endCursor = p.endCursor
					return saved
				}),
		}
	}
	function stopPage(page: Page<R>) {
		page.active = false
		page.revision++
		unconfirmed.delete(page)
		page.release()
		if (page.split) for (const child of page.split) stopPage(child)
	}
	function output() {
		if (stopped || hydrating) return
		// A restored range remains historical until every saved interval has a
		// fresh answer. Do not replace it with a fresh prefix while peers load.
		if (restoring || invalidated) {
			if (
				pages.some(
					(page) => !page.result || page.split || page.result.pageStatus === 'SplitRequired',
				)
			)
				return
			restoring = false
			invalidated = false
		}
		const visible: Page<R>[] = []
		for (const p of pages) {
			if (!p.result || p.result.pageStatus === 'SplitRequired') break
			visible.push(p)
		}
		if (pages.length < wanted && visible.length === pages.length) {
			if (!pages.at(-1)!.result!.isDone) {
				append()
				return
			}
			wanted = pages.length
		}
		const incomplete = pages.some((page) => page.result?.pageStatus === 'SplitRequired')
		if (visible.length < pages.length && !incomplete) return
		if (!visible.length && !incomplete) return
		const unique = new Map<string | number, R>()
		for (const p of visible) for (const row of p.result!.page) unique.set(config.key(row), row)
		const saved = incomplete ? undefined : snapshot()
		if (
			saved &&
			// SAFETY: saved rows originate in Convex query results; cursor metadata is Convex-serializable.
			new TextEncoder().encode(JSON.stringify(convexToJson(saved as Value))).byteLength >
				config.maxBytes
		) {
			if (pages.length > 1) {
				const removed = pages.pop()!
				stopPage(removed)
				wanted = pages.length
				loading?.reject(new SyncError('Paginated collection exceeds retention.maxEntryBytes'))
				loading = undefined
				output()
				return
			}
			config.fail(new SyncError('Paginated collection exceeds retention.maxEntryBytes'))
			return
		}
		config.publish(
			[...unique.values()],
			saved,
			visible.length === pages.length && !visible.at(-1)!.result!.isDone,
		)
		if (visible.length === pages.length) {
			loading?.resolve()
			loading = undefined
			if (pages.length < wanted && !pages.at(-1)!.result!.isDone) append()
		}
	}
	function complete(parent: Page<R>) {
		const children = parent.split
		if (!children || children.some((p) => !p.result)) return
		const index = pages.indexOf(parent)
		if (index < 0) return
		parent.split = undefined
		stopPage(parent)
		pages.splice(index, 1, ...children)
		for (const child of children) complete(child)
		output()
	}
	function admit() {
		if (admitting) return
		admitting = true
		try {
			while (!stopped && waiting.length && unconfirmed.size < restoreConcurrency) {
				const page = waiting.shift()!
				if (!page.active) continue
				unconfirmed.add(page)
				install(page)
			}
		} finally {
			admitting = false
		}
	}
	function subscribe(page: Page<R>) {
		if (restoring) {
			waiting.push(page)
			admit()
		} else install(page)
	}
	function install(page: Page<R>) {
		const revision = ++page.revision
		const accept = (value: unknown) => {
			if (stopped || !page.active || revision !== page.revision || value === undefined) return
			try {
				if (
					!isObject(value) ||
					!Array.isArray(value.page) ||
					!value.page.every(isObject) ||
					typeof value.continueCursor !== 'string' ||
					typeof value.isDone !== 'boolean'
				)
					throw new SyncError('Invalid paginated query result')
				// SAFETY: native rows passed structural checks; the query owns their typed projection.
				page.result = value as Result<R>
				const result = page.result
				// A metered kit query can hit its budget exactly at a sealed end. Its
				// explicit completeness proves that interval fulfilled; splitting it
				// again would recurse forever when its only row is the split point.
				if (
					result.pageStatus === 'SplitRequired' &&
					result.completeness === 'complete' &&
					page.endCursor === result.continueCursor
				) {
					result.pageStatus = null
					result.splitCursor = null
				}
				if (
					!page.split &&
					result.splitCursor &&
					(result.pageStatus === 'SplitRequired' ||
						result.pageStatus === 'SplitRecommended' ||
						result.page.length > config.size * 2)
				) {
					const left = make(page.cursor, result.splitCursor),
						right = make(result.splitCursor, result.continueCursor)
					page.split = [left, right]
					subscribe(left)
					subscribe(right)
				}
				for (const parent of pages)
					if (parent.split?.includes(page)) {
						complete(parent)
						return
					}
				output()
			} catch (cause) {
				config.fail(cause)
				loading?.reject(cause)
				loading = undefined
			} finally {
				unconfirmed.delete(page)
				admit()
			}
		}
		page.accept = accept
		const release = config.subscribe(input(page), accept, (cause) => {
			if (stopped || !page.active || revision !== page.revision) return
			if (invalidCursor(cause)) {
				reset()
				return
			}
			config.fail(cause)
			loading?.reject(cause)
			loading = undefined
		})
		page.release = release
		if (!page.active) release()
	}
	function make(cursor: string | null, endCursor?: string): Page<R> {
		return { cursor, endCursor, release: () => {}, active: true, revision: 0, accept: () => {} }
	}
	function append() {
		const previous = pages.at(-1)
		if (!previous?.result || previous.result.isDone) return
		const cursor = previous.result.continueCursor
		// ConvexReactClient journals seal these boundaries. Explicit bounds also preserve them
		// for clients/transports without journals and prevent holes during a boundary insertion.
		const next = make(cursor)
		pages.push(next)
		if (previous.endCursor === undefined) {
			previous.active = false
			previous.release()
			previous.active = true
			previous.endCursor = cursor
			subscribe(previous)
		}
		subscribe(next)
	}
	function reset() {
		restoredSnapshot = undefined
		waiting = []
		unconfirmed.clear()
		for (const page of pages) stopPage(page)
		pages = []
		wanted = 1
		restoring = false
		invalidated = false
		restoredMore = false
		config.reset?.()
		id = ++paginationId
		const first = make(null)
		pages.push(first)
		subscribe(first)
	}
	return {
		snapshot: () => {
			if (
				!pages.length ||
				pages.some((page) => page.split || page.result?.pageStatus === 'SplitRequired')
			)
				return
			return pages.every((page) => page.result) ? snapshot() : restoredSnapshot
		},
		get id() {
			return id
		},
		configure(next: typeof config) {
			config = next
			rebind = true
		},
		start() {
			stopped = false
			if (rebind) {
				rebind = false
				invalidated = true
				// Adoption changes admission authority, including callbacks already installed.
				for (const page of pages) {
					stopPage(page)
					page.split = undefined
					page.active = true
					page.result = undefined
				}
				for (const page of pages) subscribe(page)
			}
			if (!pages.length) {
				const first = make(null)
				pages.push(first)
				subscribe(first)
			}
		},
		stop() {
			restoredSnapshot = undefined
			stopped = true
			invalidated = false
			waiting = []
			unconfirmed.clear()
			for (const page of pages) stopPage(page)
			pages = []
			loading?.reject(new SyncError('Collection subscription stopped'))
			loading = undefined
		},
		invalidate() {
			restoredSnapshot = undefined
			invalidated = true
			const clear = (page: Page<R>) => {
				page.result = undefined
				if (page.split) for (const child of page.split) clear(child)
			}
			for (const page of pages) clear(page)
		},
		loadMore() {
			if (loading) return loading.promise
			if (!pages.at(-1)?.result || pages.at(-1)!.result!.isDone) return Promise.resolve()
			wanted = pages.length + 1
			loading = pending()
			const result = loading.promise
			append()
			return result
		},
		hasMore: () => (pages.at(-1)?.result ? !pages.at(-1)!.result!.isDone : restoredMore),
		restore(value: unknown): R[] | undefined | null {
			if (
				!isObject(value) ||
				value.version !== 2 ||
				!Array.isArray(value.pages) ||
				!value.pages.length
			)
				return
			const rows: R[] = []
			const restored: Page<R>[] = []
			for (const p of value.pages) {
				if (
					!isObject(p) ||
					!Array.isArray(p.rows) ||
					!p.rows.every(isObject) ||
					!(p.cursor === null || typeof p.cursor === 'string') ||
					typeof p.continueCursor !== 'string' ||
					typeof p.isDone !== 'boolean' ||
					!(p.endCursor === undefined || typeof p.endCursor === 'string')
				)
					throw new SyncError('Invalid saved paginated collection')
				const previous = restored.at(-1)
				if (
					(restored.length === 0 ? p.cursor !== null : p.cursor !== previous!.endCursor) ||
					(p.endCursor !== undefined && p.endCursor !== p.continueCursor)
				)
					throw new SyncError('Invalid saved paginated interval')
				// Seal the shared boundary from the saved continuation even for older
				// snapshots which did not explicitly record an intermediate endCursor.
				restored.push(make(p.cursor, p.endCursor ?? p.continueCursor))
				// SAFETY: persisted rows passed the object-array check above; the query owns the projection.
				rows.push(...(p.rows as R[]))
			}
			wanted = value.pages.length
			// SAFETY: every saved page above passed the isDone boolean check.
			restoredMore = !(value.pages.at(-1) as Record<string, unknown>).isDone
			// The final page retains its original open/bounded contract; every
			// preceding page is sealed against the next saved cursor.
			// SAFETY: each saved page above passed the cursor, rows and result metadata checks.
			restored.at(-1)!.endCursor = (value.pages.at(-1) as SavedPages<R>['pages'][number]).endCursor
			// SAFETY: the complete saved range passed the structural checks above.
			restoredSnapshot = value as SavedPages<R>
			if (!stopped) {
				waiting = []
				unconfirmed.clear()
				for (const page of pages) stopPage(page)
				pages = restored
				restoring = true
				hydrating = true
				try {
					// Keep admission separate from pages, which split callbacks splice.
					waiting = [...restored]
					admit()
				} finally {
					hydrating = false
					// Cached SDK subscriptions may answer synchronously. Let the caller
					// install the saved frame before publishing their fresh replacement.
					queueMicrotask(output)
				}
				// A synchronous SDK cursor refusal reset this range while installing
				// its subscriptions. The caller must not publish those invalid rows.
				if (pages !== restored) return null
			}
			return rows
		},
		async refresh(fetch: (args: DefaultFunctionArgs) => Promise<Value>) {
			// The admitted restore already obtains fresh answers for every interval.
			// Share that work rather than opening a second, unbounded query set.
			if (restoring && !invalidated) {
				loading ??= pending()
				return loading.promise
			}
			try {
				await Promise.all(
					pages.map(async (page) => {
						const accept = page.accept
						const value = await fetch(input(page))
						accept(value)
					}),
				)
			} catch (cause) {
				if (!invalidCursor(cause)) throw cause
				loading ??= pending()
				const complete = loading.promise
				reset()
				await complete
			}
		},
		async fresh(fetch: (args: DefaultFunctionArgs) => Promise<Value>) {
			const rows: R[] = []
			let cursor: string | null = null
			for (let i = 0; i < Math.max(wanted, pages.length); i++) {
				const value = await fetch({ paginationOpts: { numItems: config.size, cursor } })
				if (
					!isObject(value) ||
					!Array.isArray(value.page) ||
					!value.page.every(isObject) ||
					typeof value.continueCursor !== 'string' ||
					typeof value.isDone !== 'boolean'
				)
					throw new SyncError('Invalid fresh paginated query result')
				// SAFETY: fresh native rows passed the object-array check above.
				rows.push(...(value.page as R[]))
				if (value.isDone) break
				cursor = value.continueCursor
			}
			return rows
		},
	}
}
export function invalidCursor(cause: unknown) {
	return (
		(cause instanceof Error && cause.message.includes('InvalidCursor')) ||
		(isObject(cause) && cause.code === 'invalid-cursor') ||
		(isObject(cause) &&
			isObject(cause.data) &&
			((cause.data.paginationError === 'InvalidCursor' &&
				cause.data.isConvexSystemError === true) ||
				cause.data.code === 'invalid-cursor'))
	)
}

function pending() {
	let resolve!: () => void, reject!: (cause: unknown) => void
	const promise = new Promise<void>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}
function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}
