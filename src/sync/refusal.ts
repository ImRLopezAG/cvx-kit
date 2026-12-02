/* oxlint-disable anti-slop/no-unknown-parameters -- Refusal classification inspects opaque errors delivered by Convex. */
import { LocalClientError } from './client'
import type { DefaultFunctionArgs } from 'convex/server'
import { convexToJson, type Value } from 'convex/values'

/** Refusals cover caller args, never a client cache or pagination configuration. */
export function refusalIdentity(scope: string, name: string, args: DefaultFunctionArgs): string {
	const { paginationOpts: _pagination, ...caller } = args
	// SAFETY: public query arguments are Convex values; convexToJson sorts object keys recursively.
	return 'refusal:' + JSON.stringify([scope, name, convexToJson(caller as Value)])
}
export function isRefusalMarker(key: string | null): key is string {
	return key !== null && key.startsWith('refusal:')
}
/** Storage identities carry the caller args, so no secondary metadata index is needed. */
export function refusalForStorage(key: string): string | undefined {
	try {
		const parts = JSON.parse(key)
		if (!Array.isArray(parts) || parts[0] !== 1 || parts.length !== 9) return
		// The args have already been canonicalized as native Convex JSON.
		const { paginationOpts: _pagination, ...caller } = JSON.parse(parts[7])
		return 'refusal:' + JSON.stringify([parts[1], parts[3], caller])
	} catch {
		return
	}
}

/** One revocable capability used by every publication and persisted write. */
export function refusalFence(load: () => Promise<(string | null)[]>) {
	const denied = new Set<string>()
	const epochs = new Map<string, number>()
	const granted = new Set<string>()
	let loaded = false
	async function reload() {
		const markers = await load()
		for (const key of markers) if (isRefusalMarker(key) && !granted.has(key)) denied.add(key)
		loaded = true
	}
	let ready = reload()
	void ready.catch(() => {})
	return {
		get ready() {
			return ready
		},
		get loaded() {
			return loaded
		},
		async retry() {
			ready = reload()
			void ready.catch(() => {})
			await ready
		},
		deny(key: string) {
			denied.add(key)
			granted.delete(key)
			epochs.set(key, (epochs.get(key) ?? 0) + 1)
		},
		has: (key: string) => denied.has(key),
		clear() {
			denied.clear()
			epochs.clear()
			granted.clear()
		},
		acquire(key: string) {
			const epoch = epochs.get(key) ?? 0
			const current = () => epoch === (epochs.get(key) ?? 0)
			const allows = () => current() && !denied.has(key) && (loaded || granted.has(key))
			return {
				key,
				current,
				allows,
				grant() {
					if (!current()) return false
					denied.delete(key)
					granted.add(key)
					return true
				},
			}
		},
	}
}
export type RefusalPermit = ReturnType<ReturnType<typeof refusalFence>['acquire']>

/** Older durable markers contain no server diagnostics, only the denied query identity. */
export function restoredRefusalError() {
	return Object.assign(new Error('Access refused; waiting for a fresh server answer'), {
		code: 'QUERY_REFUSED',
	})
}

/** Only an expired/missing mutation session holds later commands by default. */
export function sessionRefusal(error: unknown): boolean {
	if (!(error instanceof Object)) return false
	if ('data' in error && sessionRefusal(error.data)) return true
	return 'code' in error && error.code === 'UNAUTHENTICATED'
}

/** Subscription errors are server answers unless explicitly identified as local transport failures. */
export function queryRefusal(error: unknown): boolean {
	if (error instanceof LocalClientError) return false
	if (error instanceof Object) {
		// ConvexError data (including arbitrary app data) is always a server answer.
		if ('data' in error) return true
		if (
			'name' in error &&
			['AbortError', 'TimeoutError', 'NetworkError', 'ClientClosedError'].includes(
				String(error.name),
			)
		)
			return false
		if (
			'code' in error &&
			['ECONNRESET', 'ECONNREFUSED', 'ENETDOWN', 'ETIMEDOUT', 'CLIENT_CLOSED'].includes(
				String(error.code),
			)
		)
			return false
	}
	return true
}
