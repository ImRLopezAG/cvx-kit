/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Subscription failures are opaque transport values. */
import { createCollection, type Collection, type SyncConfig, type UtilsRecord } from '@tanstack/db'
import type { PaginationResult } from 'convex/server'
import type { SyncState } from './client'

type Key = string | number
type Boundary = { token: string | null }
type Range = { start: Boundary; end?: Boundary }
export type GridFrame<R extends object> = PaginationResult<R> & {
	readonly startCursor: string | null
	readonly revision: number
	readonly navigationId: number
}
export type GridView<R extends object> = {
	readonly collection: Collection<GridFrame<R>, string, UtilsRecord, never>
	getFrame(): GridFrame<R> | undefined
	getState(): SyncState
	preload(): Promise<void>
	awaitSync(): Promise<void>
	nextPage(): Promise<boolean>
	previousPage(): Promise<boolean>
	setAnchor(key: Key | undefined): void
	dispose(): Promise<void>
}
type Watch<R> = (
	range: { cursor: string | null; endCursor?: string },
	receive: (page: PaginationResult<R>) => void,
	fail: (error: unknown) => void,
) => () => void
type Frame<R> = {
	result: PaginationResult<R>
	range: Range
	upper: Boundary
	revision: number
	historical?: boolean
}

/** One shared query-start range, with private live ranges for each viewport. */
export function gridFamily<R extends object>(
	watch: Watch<R>,
	sessionClosed: () => boolean,
	storage: {
		read(): Promise<PaginationResult<R> | undefined>
		write(result: PaginationResult<R>): void
		exact(result: PaginationResult<R>): void
		invalidate(): void
		flush(): Promise<void>
		getError(): unknown
	},
) {
	const root: Boundary = { token: null }
	const head = mounted<R>({ start: root }, (range, receive, fail) =>
		watch(
			range,
			(raw) => {
				storage.exact(raw)
				receive(raw)
			},
			fail,
		),
	)
	const views = new Set<GridView<R>>()
	head.listeners.add(() => {
		if (head.error !== undefined) storage.invalidate()
		else if (head.frame && !head.frame.historical) storage.write(head.frame.result)
	})
	void storage.read().then((result) => {
		if (result) head.restore(result)
	})
	function view(): GridView<R> {
		let current = head
		let scratch: ReturnType<typeof mounted<R>> | undefined
		let history: Boundary[] = []
		let disposed = false
		let frame: GridFrame<R> | undefined
		let params: Parameters<SyncConfig<GridFrame<R>, string>['sync']>[0] | undefined
		let state: SyncState = { status: 'loading', empty: undefined, restarted: false }
		let unsubscribe = () => {}
		function publish() {
			if (disposed || !params) return
			if (current.error !== undefined) {
				state = { ...state, status: 'error', error: current.error, empty: undefined }
				frame = undefined
				params.begin()
				params.truncate({ markReady: false })
				params.commit()
				return
			}
			const visible = current.frame
			if (!visible) return
			frame = {
				...visible.result,
				startCursor: visible.range.start.token,
				revision: visible.revision,
				navigationId: 0,
			}
			state = {
				...state,
				status: visible.historical ? 'historical' : 'live',
				empty: frame.page.length === 0,
				persistenceError: storage.getError(),
			}
			params.begin({ snapshot: true })
			params.write({ type: 'insert', value: frame })
			params.commit()
			params.markReady()
		}
		function listen() {
			unsubscribe()
			const source = current
			source.listeners.add(publish)
			unsubscribe = () => source.listeners.delete(publish)
			publish()
		}
		const collection = createCollection<GridFrame<R>, string>({
			getKey: () => 'frame',
			singleResult: true,
			sync: {
				sync(next) {
					params = next
					listen()
					return () => {
						params = undefined
						unsubscribe()
					}
				},
			},
		})
		async function awaitSync() {
			if (disposed || sessionClosed()) throw new Error('Grid has been disposed')
			void collection.preload().catch(() => {})
			await current.awaitSync()
			await storage.flush()
			publish()
		}
		async function navigate(back: boolean) {
			await awaitSync()
			const origin = current.frame!
			if (back ? origin.range.start === root : origin.result.isDone) return false
			const start = back ? (history.pop() ?? root) : origin.upper
			scratch?.stop()
			const candidate = mounted({ start, end: back ? origin.range.start : undefined }, watch)
			scratch = candidate
			try {
				await candidate.awaitSync()
				if (disposed || sessionClosed()) throw new Error('Grid has been disposed')
				if (!back) history.push(origin.range.start)
				if (history.length > 32) history.splice(1, 1)
				const previous = current
				unsubscribe()
				current = back && start === root ? head : candidate
				if (current !== candidate) candidate.stop()
				scratch = undefined
				listen()
				if (previous !== head) previous.stop()
				return true
			} catch (error) {
				candidate.stop()
				throw error
			}
		}
		const result: GridView<R> = {
			collection,
			getFrame: () => frame,
			getState: () => state,
			preload: async () => {
				await collection.preload()
			},
			awaitSync,
			nextPage: () => navigate(false),
			previousPage: () => navigate(true),
			setAnchor() {},
			async dispose() {
				if (disposed) return
				disposed = true
				unsubscribe()
				scratch?.stop()
				if (current !== head) current.stop()
				frame = undefined
				history = []
				state = { ...state, status: 'closed', empty: undefined }
				await collection.cleanup({ dependents: true })
				views.delete(result)
			},
		}
		views.add(result)
		return result
	}
	return {
		view,
		async close() {
			head.stop()
			await Promise.all([...views].map((view) => view.dispose()))
		},
	}
}

function deferred() {
	let resolve!: () => void
	let reject!: (error: unknown) => void
	const promise = new Promise<void>((yes, no) => {
		resolve = yes
		reject = no
	})
	void promise.catch(() => {})
	return { promise, resolve, reject }
}

function mounted<R extends object>(initial: Range, watch: Watch<R>) {
	let frame: Frame<R> | undefined
	let revision = 0
	let error: unknown
	let active = true
	let received = false
	let stop = () => {}
	const ready = deferred()
	const listeners = new Set<() => void>()
	function fail(cause: unknown) {
		if (!active) return
		received = true
		error = cause
		frame = undefined
		ready.reject(cause)
		for (const listener of listeners) listener()
	}
	stop = watch(
		{ cursor: initial.start.token, endCursor: initial.end?.token ?? undefined },
		(raw) => {
			if (!active || raw === undefined) return
			received = true
			frame = {
				result: initial.end ? { ...raw, continueCursor: initial.end.token!, isDone: false } : raw,
				range: initial,
				upper: initial.end ?? { token: raw.continueCursor },
				revision: ++revision,
			}
			ready.resolve()
			for (const listener of listeners) listener()
		},
		fail,
	)
	return {
		get frame() {
			return frame
		},
		get error() {
			return error
		},
		listeners,
		restore(result: PaginationResult<R>) {
			if (!active || received) return
			frame = {
				result,
				range: initial,
				upper: { token: result.continueCursor },
				revision: ++revision,
				historical: true,
			}
			for (const listener of listeners) listener()
		},
		async awaitSync() {
			await ready.promise
			if (error !== undefined) throw error
		},
		stop() {
			active = false
			stop()
			frame = undefined
			ready.reject(new Error('Grid has been disposed'))
		},
	}
}
