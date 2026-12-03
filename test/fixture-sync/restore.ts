import type { DefaultFunctionArgs } from 'convex/server'
import type { KitClient } from '../../src/sync'
type Watch = {
	args: DefaultFunctionArgs
	yes: (value: never) => void
	no?: (error: Error) => void
	active: boolean
}
export type RestoreRow = { _id: string; value: number }
/** Controlled network boundary; cursor intervals have fixed numeric upper bounds. */
export function restoreTransport(count: number, delay = 0, paused = false) {
	const rows: RestoreRow[] = Array.from({ length: count }, (_, value) => ({
		_id: String(value),
		value,
	}))
	const watches = new Set<Watch>()
	function answer(watch: Watch) {
		// SAFETY: this fixture only receives the typed page options supplied by kitCollection.
		const opts = watch.args.paginationOpts as {
			cursor: string | null
			endCursor?: string
			numItems: number
		}
		const from = opts.cursor === null ? -1 : Number(opts.cursor)
		const page = rows
			.filter(
				(row) =>
					row.value > from && (opts.endCursor === undefined || row.value <= Number(opts.endCursor)),
			)
			.slice(0, opts.endCursor === undefined ? opts.numItems : undefined)
		const last = page.at(-1)?.value ?? from
		const result = {
			page,
			continueCursor: opts.endCursor ?? String(last),
			isDone: !rows.some((row) => row.value > last),
		}
		if (watch.active) {
			// SAFETY: the fixture's single query returns exactly this native page result.
			watch.yes(result as never)
		}
	}
	const client: KitClient = {
		onUpdate(_query, args, yes, no) {
			// SAFETY: the fixture has one query shape; the callback generic erases only its page type.
			const watch = { args, yes: yes as (value: never) => void, no, active: true }
			watches.add(watch)
			if (!paused) {
				if (delay) setTimeout(() => answer(watch), delay)
				else queueMicrotask(() => answer(watch))
			}
			const release = () => {
				watch.active = false
				watches.delete(watch)
			}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	return {
		client,
		rows,
		watches: () => [...watches],
		answer,
		fail(watch: Watch) {
			watch.no?.(new Error('InvalidCursor'))
		},
	}
}
