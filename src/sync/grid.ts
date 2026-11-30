import { observableSnapshot } from './observable'
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Subscription failures are opaque transport values. */
import { createCollection, type Collection, type SyncConfig, type UtilsRecord } from '@tanstack/db'
import type { PaginationResult } from 'convex/server'
import type { SyncState } from './client'
import type { RefusalPermit } from './refusal'

type Key = string | number
type Boundary = { token: string | null }
type Range = { start: Boundary; end?: Boundary }
export type GridFrame<R extends object> = PaginationResult<R> & {
	readonly startCursor: string | null
	readonly revision: number
	readonly navigationId: number
}
export type GridView<R extends object> = {
	readonly collection: Collection<GridFrame<R>, string, UtilsRecord, never> & { singleResult: true }
	getFrame(): GridFrame<R> | undefined
	getState(): SyncState
	subscribeState(listener: () => void): () => void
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
		invalidate(error?: unknown): void
		flush(): Promise<void>
		getError(): unknown
		subscribe(listener: () => void): () => void
		online(): boolean
	},
	keyOf: (row: R) => Key = defaultKey,
	isCursorError: (error: unknown) => boolean = () => false,
	consumers: (count: number) => void = () => {},
	permit: RefusalPermit,
) {
	let root: Boundary = { token: null }
	let navigationId = 0
	let familyError: unknown
	let ended = false
	const events = new Set<() => void>()
	const connectionEvents = new Set<() => void>()
	const staleFrames = new WeakSet<object>()
	const views = new Set<GridView<R>>()
	const failure = deferred()
	function failFamily(cause: unknown, invalidate = true) {
		if (ended) return
		familyError = cause
		ended = true
		failure.reject(cause)
		head.stop()
		if (invalidate) storage.invalidate(cause)
		for (const event of events) event()
	}
	const guardedWatch: Watch<R> = (range, receive, fail) => {
		const identity = navigationId
		let active = true
		const release = watch(
			range,
			(raw) => {
				if (active && !ended && identity === navigationId && permit.grant()) receive(raw)
			},
			(cause) => {
				if (!active || ended || identity !== navigationId) return
				if (isCursorError(cause) && navigationId === 0) {
					++navigationId
					storage.invalidate()
					head.stop()
					root = { token: null }
					queueMicrotask(() => {
						if (ended) return
						head = makeHead()
						for (const event of events) event()
					})
					return
				}
				failFamily(cause)
				fail(cause)
			},
		)
		return () => {
			if (!active) return
			active = false
			release()
		}
	}
	function makeHead() {
		const source = mounted<R>(
			{ start: root },
			(range, receive, fail) =>
				guardedWatch(
					range,
					(raw) => {
						if (range.endCursor === undefined) storage.exact(raw)
						receive(raw)
					},
					fail,
				),
			{ keyOf, head: true, onError: failFamily },
		)
		source.listeners.add(() => {
			if (source.frame && !storage.online()) staleFrames.add(source.frame)
			if (!ended && source.frame && !source.frame.historical) storage.write(source.frame.result)
		})
		return source
	}
	let head = makeHead()
	const restoring = head
	void storage.read().then((result) => {
		if (result && head === restoring && permit.allows()) head.restore(result)
	})
	function view(): GridView<R> {
		let current = head
		let scratch: ReturnType<typeof mounted<R>> | undefined
		let history: Boundary[] = []
		let sparse: Boundary[] = []
		let forgotten = 0
		function remember(boundary: Boundary) {
			if (history.at(-1) === boundary) return
			history.push(boundary)
			if (history.length > 32) {
				const removed = history.shift()!
				if (++forgotten % 32 === 0) {
					sparse.push(removed)
					if (sparse.length > 32) sparse.shift()
				}
			}
		}
		let observedStart = root
		let disposed = false
		const cancellations = new Set<() => void>()
		function assertOpen() {
			if (disposed || sessionClosed()) throw new Error('Grid has been disposed')
		}
		async function wait(pending: Promise<void>) {
			assertOpen()
			let cancel!: () => void
			const cancelled = new Promise<never>((_, reject) => {
				cancel = () => reject(new Error('Grid has been disposed'))
				cancellations.add(cancel)
			})
			try {
				await Promise.race([pending, cancelled])
				assertOpen()
			} finally {
				cancellations.delete(cancel)
			}
		}
		let frame: GridFrame<R> | undefined
		let params: Parameters<SyncConfig<GridFrame<R>, string>['sync']>[0] | undefined
		let state: SyncState = { status: 'loading', empty: undefined, restarted: false }
		let unsubscribe = () => {}
		const stateStore = observableSnapshot(() => ({
			...state,
			persistenceError: storage.getError(),
		}))
		const unobserveDurable = storage.subscribe(stateStore.notify)
		let displayed: Frame<R> | undefined
		let displayedNavigation = -1
		function connectionChanged() {
			if (!storage.online() && current.frame) staleFrames.add(current.frame)
			publish()
		}
		connectionEvents.add(connectionChanged)
		function publish() {
			if (disposed || !params) return
			if (!permit.allows() && familyError === undefined) return
			if (familyError !== undefined || current.error !== undefined) {
				state = { ...state, status: 'error', error: familyError ?? current.error, empty: undefined }
				frame = undefined
				params.begin()
				params.truncate({ markReady: false })
				params.commit()
				stateStore.notify()
				return
			}
			const visible = current.frame
			if (!visible) {
				if (frame) {
					frame = undefined
					state = { ...state, status: 'loading', empty: undefined }
					params.begin()
					params.truncate({ markReady: false })
					params.commit()
					stateStore.notify()
				}
				return
			}
			if (visible.range.start !== observedStart) {
				if (current !== head) remember(observedStart)
				observedStart = visible.range.start
			}
			if (visible !== displayed || displayedNavigation !== navigationId || !frame)
				frame = {
					...visible.result,
					startCursor: visible.range.start.token,
					revision: visible.revision,
					navigationId,
				}
			state = {
				...state,
				status: visible.historical
					? 'historical'
					: !storage.online() || staleFrames.has(visible)
						? 'stale'
						: 'live',
				empty: frame.page.length === 0,
				restarted: navigationId > 0,
				persistenceError: storage.getError(),
			}
			if (!storage.online()) staleFrames.add(visible)
			if (displayed === visible && displayedNavigation === navigationId) {
				stateStore.notify()
				return
			}
			displayed = visible
			displayedNavigation = navigationId
			params.begin({ snapshot: true })
			params.write({ type: 'insert', value: frame })
			params.commit()
			params.markReady()
			stateStore.notify()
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
					displayed = undefined
					listen()
					return () => {
						params = undefined
						unsubscribe()
					}
				},
			},
		})
		async function awaitSync() {
			for (;;) {
				assertOpen()
				if (familyError !== undefined) {
					await wait(storage.flush())
					assertOpen()
					throw familyError
				}
				void collection.preload().catch(() => {})
				const identity = navigationId
				const source = current
				try {
					await wait(source.awaitSync())
					assertOpen()
				} catch (cause) {
					assertOpen()
					if (identity !== navigationId || source !== current) continue
					await wait(storage.flush())
					assertOpen()
					throw familyError ?? cause
				}
				if (source !== current) continue
				await wait(storage.flush())
				assertOpen()
				publish()
				return
			}
		}
		let operation = 0
		async function navigate(back: boolean) {
			assertOpen()
			const id = ++operation
			scratch?.stop()
			for (;;) {
				await wait(awaitSync())
				assertOpen()
				if (id !== operation) throw new Error('Grid navigation superseded')
				const originPage = current
				const origin = current.frame!
				if (back ? origin.range.start === root : origin.result.isDone) return false
				const start = back ? (history.at(-1) ?? sparse.at(-1) ?? root) : origin.upper
				const candidate = mounted(
					{ start, end: back ? origin.range.start : undefined },
					guardedWatch,
					{
						keyOf,
						reverse: back,
						onError: failFamily,
					},
				)
				scratch = candidate
				try {
					await wait(candidate.awaitSync())
					assertOpen()
					await wait(originPage.awaitSync())
					assertOpen()
					if (id !== operation) throw new Error('Grid navigation superseded')
					// A completed repair changes the request lineage. Acquire again from that displayed frame.
					if (current !== originPage || current.frame !== origin) {
						candidate.stop()
						continue
					}
					if (back) {
						if (candidate.frame!.range.start === start) {
							if (history.at(-1) === start) history.pop()
							else sparse.pop()
						}
					} else remember(origin.range.start)
					const previous = current
					unsubscribe()
					const sameHead =
						back &&
						candidate.frame?.range.start === root &&
						head.frame &&
						candidate.frame.result.page.length > 0 &&
						candidate.frame.result.page.length === head.frame.result.page.length &&
						candidate.frame.result.page.every(
							(row, index) => keyOf(row) === keyOf(head.frame!.result.page[index]!),
						)
					current = sameHead ? head : candidate
					observedStart = current.frame!.range.start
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
		}
		function reset() {
			if (disposed) return
			unsubscribe()
			scratch?.stop()
			if (current !== head) current.stop()
			current = head
			history = []
			sparse = []
			observedStart = root
			displayed = undefined
			frame = undefined
			state = {
				...state,
				status: familyError === undefined ? 'loading' : 'error',
				empty: undefined,
				restarted: navigationId > 0,
				error: familyError,
			}
			if (params) {
				params.begin()
				params.truncate({ markReady: false })
				params.commit()
			}
			listen()
		}
		events.add(reset)

		const result: GridView<R> = {
			collection,
			getFrame: () => frame,
			getState: stateStore.get,
			subscribeState: stateStore.subscribe,
			preload: async () => {
				assertOpen()
				if (familyError !== undefined) throw familyError
				await wait(Promise.race([collection.preload(), failure.promise]))
				assertOpen()
			},
			awaitSync,
			nextPage: () => navigate(false),
			previousPage: () => navigate(true),
			setAnchor(key) {
				current.anchor(key)
			},
			async dispose() {
				if (disposed) return
				disposed = true
				for (const cancel of cancellations) cancel()
				cancellations.clear()
				events.delete(reset)
				connectionEvents.delete(connectionChanged)
				unobserveDurable()
				unsubscribe()
				scratch?.stop()
				if (current !== head) current.stop()
				frame = undefined
				history = []
				sparse = []
				state = { ...state, status: 'closed', empty: undefined }
				await collection.cleanup({ dependents: true })
				stateStore.notify()
				views.delete(result)
				consumers(views.size)
			},
		}
		views.add(result)
		consumers(views.size)
		return result
	}
	return {
		view,
		connectionChanged() {
			if (!storage.online() && head.frame) staleFrames.add(head.frame)
			for (const event of connectionEvents) event()
		},
		deny: (cause: unknown) => failFamily(cause, false),
		evictHistorical: () => head.evictHistorical(),
		async close() {
			ended = true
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

function mounted<R extends object>(
	initial: Range,
	watch: Watch<R>,
	settings: {
		keyOf: (row: R) => Key
		head?: boolean
		reverse?: boolean
		onError?: (error: unknown) => void
	} = { keyOf: defaultKey },
) {
	let frame: Frame<R> | undefined
	let revision = 0
	let error: unknown
	let active = true
	let received = false
	let epoch = 0
	let stop = () => {}
	let ready = deferred()
	let preferred: Key | undefined
	const listeners = new Set<() => void>()
	let batchSplits = 0
	let totalSplits = 0
	let search: { todo: Range[]; key?: Key; fallback?: Range } | undefined
	function notify() {
		for (const listener of listeners) listener()
	}
	function fail(cause: unknown) {
		if (!active) return
		received = true
		error = cause
		frame = undefined
		++epoch
		stop()
		ready.reject(cause)
		notify()
		settings.onError?.(cause)
	}
	function replace(range: Range, yieldWork = false) {
		const generation = ++epoch
		stop()
		const resume = () => {
			if (active && epoch === generation) open(range, generation)
		}
		if (yieldWork) setTimeout(resume, 0).unref?.()
		else queueMicrotask(resume)
	}
	function open(range: Range, generation: number) {
		const release = watch(
			{ cursor: range.start.token, endCursor: range.end?.token ?? undefined },
			(raw) => {
				if (!active || epoch !== generation || raw === undefined) return
				received = true
				const hint = raw.pageStatus === 'SplitRequired' || raw.pageStatus === 'SplitRecommended'
				if (hint) {
					if (!search) {
						ready.resolve()
						ready = deferred()
						const anchor =
							frame?.result.page.find((row) => settings.keyOf(row) === preferred) ??
							frame?.result.page[0]
						search = {
							todo: [],
							key:
								!settings.head && !settings.reverse && anchor ? settings.keyOf(anchor) : undefined,
						}
					}
					if (!raw.splitCursor) {
						fail(new Error('Grid split response is missing a boundary'))
						return
					}
					const end = range.end ?? frame?.upper ?? { token: raw.continueCursor }
					const cut: Boundary = { token: raw.splitCursor }
					const left: Range = { start: range.start, end: cut }
					const right: Range = { start: cut, end }
					search.todo.push(settings.reverse ? left : right)
					// Keep the search and its readiness pending across cooperative work batches.
					if (++totalSplits > 4096) {
						fail(new Error('Grid repair exceeds the supported limit of 4096 split responses'))
						return
					}
					const yieldWork = ++batchSplits === 64
					if (yieldWork) batchSplits = 0
					replace(settings.reverse ? right : left, yieldWork)
					return
				}
				if (search) {
					const contains =
						search.key !== undefined && raw.page.some((row) => settings.keyOf(row) === search!.key)
					if (raw.page.length) search.fallback ??= range
					if (!settings.head && !contains && (search.key !== undefined || !raw.page.length)) {
						const next = search.todo.pop()
						if (next) {
							replace(next)
							return
						}
						const fallback = search.fallback
						search.key = undefined
						if (fallback && fallback !== range) {
							replace(fallback)
							return
						}
					}
				}
				search = undefined
				batchSplits = 0
				totalSplits = 0
				frame = {
					result: range.end ? { ...raw, continueCursor: range.end.token!, isDone: false } : raw,
					range,
					upper: range.end ?? { token: raw.continueCursor },
					revision: ++revision,
				}
				notify()
				// Freeze the displayed upper boundary so live inserts cannot silently shorten its coverage.
				if (!range.end && !raw.isDone) {
					replace({ start: range.start, end: frame.upper })
					return
				}
				ready.resolve()
			},
			(cause) => {
				if (epoch === generation) fail(cause)
			},
		)
		if (!active || epoch !== generation) release()
		else stop = release
	}
	queueMicrotask(() => {
		if (active) open(initial, epoch)
	})
	return {
		get frame() {
			return frame
		},
		get error() {
			return error
		},
		listeners,
		anchor(key: Key | undefined) {
			preferred = key
		},
		evictHistorical() {
			if (frame?.historical) {
				frame = undefined
				notify()
			}
		},
		restore(result: PaginationResult<R>) {
			if (!active || received) return
			frame = {
				result,
				range: initial,
				upper: { token: result.continueCursor },
				revision: ++revision,
				historical: true,
			}
			notify()
		},
		async awaitSync() {
			for (;;) {
				const pending = ready
				await pending.promise
				if (error !== undefined) throw error
				if (pending === ready) return
			}
		},
		stop() {
			active = false
			++epoch
			stop()
			frame = undefined
			ready.reject(new Error('Grid has been disposed'))
		},
	}
}

function defaultKey<R extends object>(row: R): Key {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Validate the default external document key.
	if ('_id' in row && typeof row._id === 'string') return row._id
	throw new Error('Supply getKey for grid projections')
}
