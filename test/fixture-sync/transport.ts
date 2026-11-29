/* oxlint-disable anti-slop/no-unknown-parameters -- The controlled transport receives opaque Convex results and errors. */
import type { DefaultFunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server'
import type { ConvexClient } from 'convex/browser'
import type { ConvexReactClient } from 'convex/react'
import type { convexTest } from 'convex-test'

/** Only delivery is controlled. Every result runs the actual validated Convex query. */
export function transport(db: Pick<ReturnType<typeof convexTest>, 'query'>, paused = false) {
	const watches = new Set<() => Promise<void>>()
	const slots = new Map<() => Promise<void>, () => number>()
	const argumentsByWatch = new Map<() => Promise<void>, DefaultFunctionArgs>()
	let peakWatches = 0
	let peakRowSlots = 0
	function rowSlots() {
		return [...slots.values()].reduce((sum, size) => sum + size(), 0)
	}
	function sample() {
		peakWatches = Math.max(peakWatches, watches.size)
		peakRowSlots = Math.max(peakRowSlots, rowSlots())
	}
	const emptyEmissions = new Set<() => void>()
	let queries = 0
	let required = 0
	let recommended = 0
	const retired = new Set<() => Promise<void>>()
	const unboundedRetired = new Set<() => Promise<void>>()
	const client: Pick<ConvexClient, 'onUpdate'> = {
		onUpdate(ref, args, receive, onError) {
			// SAFETY: simulate the transport's unanswered initial notification, not a server result.
			const emitEmpty = () => receive(undefined as FunctionReturnType<typeof ref>)
			emptyEmissions.add(emitEmpty)
			let current: FunctionReturnType<typeof ref> | undefined
			const refresh = async (late = false) => {
				try {
					queries++
					// SAFETY: this transport executes only the actual query references supplied by the fixture.
					const result = await db.query<FunctionReference<'query'>>(
						ref as FunctionReference<'query'>,
						args,
					)
					if (late || watches.has(refresh)) {
						current = result
						if (result instanceof Object && 'pageStatus' in result) {
							if (result.pageStatus === 'SplitRequired') required++
							if (result.pageStatus === 'SplitRecommended') recommended++
						}
						sample()
						receive(result)
					}
				} catch (error) {
					if (late || watches.has(refresh))
						onError?.(error instanceof Error ? error : new Error(String(error)))
				}
			}
			watches.add(refresh)
			argumentsByWatch.set(refresh, args)
			slots.set(refresh, () => pageSlots(current))
			sample()
			if (!paused) void refresh()
			const release = () => {
				const late = () => refresh(true)
				retired.add(late)
				if (retired.size > 4) retired.delete(retired.values().next().value!)
				if (args.paginationOpts instanceof Object && !('endCursor' in args.paginationOpts)) {
					unboundedRetired.add(late)
					if (unboundedRetired.size > 4)
						unboundedRetired.delete(unboundedRetired.values().next().value!)
				}
				slots.delete(refresh)
				argumentsByWatch.delete(refresh)
				watches.delete(refresh)
				emptyEmissions.delete(emitEmpty)
			}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => current })
		},
	}
	const watchClient: Pick<ConvexReactClient, 'watchQuery'> = {
		watchQuery(ref, ...[args]) {
			let current: FunctionReturnType<typeof ref> | undefined
			let failure: Error | undefined
			return {
				localQueryResult() {
					if (failure) throw failure
					return current
				},
				localQueryLogs: () => undefined,
				journal: () => undefined,
				onUpdate(notify) {
					return client.onUpdate(
						ref,
						args ?? {},
						(result) => {
							current = result
							failure = undefined
							notify()
						},
						(error) => {
							failure = error
							notify()
						},
					)
				},
			}
		},
	}
	return {
		client,
		watchClient,
		emitInitialEmpty() {
			for (const emit of emptyEmissions) emit()
		},
		async deliverLateUnbounded() {
			await Promise.all([...unboundedRetired].map((refresh) => refresh()))
		},
		async deliverLate() {
			await Promise.all([...retired].map((refresh) => refresh()))
		},
		responses: () => ({ required, recommended }),
		metrics: () => ({ peakWatches, peakRowSlots, watches: watches.size, rowSlots: rowSlots() }),
		async deliverOnly(predicate: (args: DefaultFunctionArgs) => boolean, keepPaused = false) {
			paused = keepPaused
			await Promise.all(
				[...watches]
					.filter((refresh) => predicate(argumentsByWatch.get(refresh)!))
					.map((refresh) => refresh()),
			)
		},
		active: () => watches.size,
		queries: () => queries,
		pause() {
			paused = true
		},
		async deliver(keepPaused = false) {
			paused = keepPaused
			await Promise.all([...watches].map((refresh) => refresh()))
		},
	}
}

function pageSlots(value: unknown) {
	return value instanceof Object && 'page' in value && Array.isArray(value.page)
		? value.page.length
		: 0
}
