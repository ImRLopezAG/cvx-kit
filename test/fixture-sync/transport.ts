/* oxlint-disable anti-slop/no-unknown-parameters -- The controlled transport receives opaque Convex results and errors. */
import type { FunctionReference, FunctionReturnType } from 'convex/server'
import type { ConvexClient } from 'convex/browser'
import type { ConvexReactClient } from 'convex/react'
import type { convexTest } from 'convex-test'

/** Only delivery is controlled. Every result runs the actual validated Convex query. */
export function transport(db: Pick<ReturnType<typeof convexTest>, 'query'>, paused = false) {
	const watches = new Set<() => Promise<void>>()
	const emptyEmissions = new Set<() => void>()
	let queries = 0
	const retired = new Set<() => Promise<void>>()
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
						receive(result)
					}
				} catch (error) {
					if (late || watches.has(refresh))
						onError?.(error instanceof Error ? error : new Error(String(error)))
				}
			}
			watches.add(refresh)
			if (!paused) void refresh()
			return Object.assign(
				() => {
					retired.add(() => refresh(true))
					watches.delete(refresh)
					emptyEmissions.delete(emitEmpty)
				},
				{
					unsubscribe: () => {
						retired.add(() => refresh(true))
						watches.delete(refresh)
						emptyEmissions.delete(emitEmpty)
					},
					getCurrentValue: () => current,
				},
			)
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
		async deliverLate() {
			await Promise.all([...retired].map((refresh) => refresh()))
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
