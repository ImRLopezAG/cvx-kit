/* oxlint-disable anti-slop/no-unknown-parameters -- The controlled transport receives opaque Convex results and errors. */
import type { FunctionReference, FunctionReturnType } from 'convex/server'
import type { ConvexClient } from 'convex/browser'
import type { convexTest } from 'convex-test'

/** Only delivery is controlled. Every result runs the actual validated Convex query. */
export function transport(db: Pick<ReturnType<typeof convexTest>, 'query'>, paused = false) {
	const watches = new Set<() => Promise<void>>()
	let queries = 0
	const client: Pick<ConvexClient, 'onUpdate'> = {
		onUpdate(ref, args, receive, onError) {
			let current: FunctionReturnType<typeof ref> | undefined
			const refresh = async () => {
				try {
					queries++
					// SAFETY: this transport executes only the actual query references supplied by the fixture.
					const result = await db.query<FunctionReference<'query'>>(
						ref as FunctionReference<'query'>,
						args,
					)
					if (watches.has(refresh)) {
						current = result
						receive(result)
					}
				} catch (error) {
					if (watches.has(refresh))
						onError?.(error instanceof Error ? error : new Error(String(error)))
				}
			}
			watches.add(refresh)
			if (!paused) void refresh()
			return Object.assign(
				() => {
					watches.delete(refresh)
				},
				{
					unsubscribe: () => {
						watches.delete(refresh)
					},
					getCurrentValue: () => current,
				},
			)
		},
	}
	return {
		client,
		active: () => watches.size,
		queries: () => queries,
		pause() {
			paused = true
		},
		async deliver() {
			paused = false
			await Promise.all([...watches].map((refresh) => refresh()))
		},
	}
}
