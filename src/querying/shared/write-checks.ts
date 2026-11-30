/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Manifest-described checks validate raw client arguments before optimistic admission. */
import { jsonToConvex } from 'convex/values'

export type WriteCheck =
	| { op: 'min' | 'max' | 'gt' | 'lt' | 'length'; value: string }
	| { op: 'regex'; source: string; flags: string }
	| { op: 'int' | 'safe' | 'finite' }

/** These checks preserve values; their descriptions also participate in the definition fingerprint. */
export function matchesWriteCheck(check: WriteCheck, value: unknown): boolean {
	if (check.op === 'regex')
		return typeof value === 'string' && new RegExp(check.source, check.flags).test(value)
	if (check.op === 'int' || check.op === 'safe') return Number.isSafeInteger(value)
	if (check.op === 'finite') return typeof value === 'number' && Number.isFinite(value)
	if (!('value' in check)) return false
	const limit = jsonToConvex(JSON.parse(check.value))
	if (typeof limit !== 'number' && typeof limit !== 'bigint') return false
	const size =
		typeof value === 'string' ? [...value].length : Array.isArray(value) ? value.length : value
	if (typeof size !== 'number' && typeof size !== 'bigint') return false
	switch (check.op) {
		case 'min':
			return size >= limit
		case 'max':
			return size <= limit
		case 'gt':
			return size > limit
		case 'lt':
			return size < limit
		case 'length':
			return size === limit
	}
}
