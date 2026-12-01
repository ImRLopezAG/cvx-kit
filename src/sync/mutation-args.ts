/* oxlint-disable anti-slop/no-runtime-typeof -- Convex arguments may contain arbitrary nested row values at the serializer boundary. */
import type { DefaultFunctionArgs } from 'convex/server'

/** Convex reserves $ fields; TanStack publishes them as enumerable row metadata. */
export function mutationArgs(input: DefaultFunctionArgs): DefaultFunctionArgs {
	// Reserved metadata and invalid inputs must reach this boundary before Convex validates them.
	// oxlint-disable-next-line anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters -- Preserve invalid input for Convex validation after removing reserved row metadata.
	function clean(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(clean)
		if (value === null || typeof value !== 'object') return value
		const prototype = Object.getPrototypeOf(value)
		// Leave bytes and unsupported class instances to Convex's own serializer.
		if (prototype !== Object.prototype && prototype !== null) return value
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => !key.startsWith('$'))
				.map(([key, child]) => [key, clean(child)]),
		)
	}
	// SAFETY: removing reserved keys preserves the mutation argument object shape.
	return clean(input) as DefaultFunctionArgs
}
