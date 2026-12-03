import { useEffect, useLayoutEffect, useRef } from 'react'
import { useConvexAuth } from 'convex/react'
import { normalizeError } from '../normalize-error'

export type KitScopeProps = {
	kit: {
		setScope(scope: string | null): Promise<void>
		readonly initialScope?: string | null
		subscribeScopeErrors?: (listener: (cause: Error) => void) => () => void
	}
	scope: string | null
	/** Token viewer/organisation identity, excluding query-derived grants. */
	identity?: string | null
	/** Report failed opens after requesting pending, and terminal retirement of an opened scope. */
	onError?: (cause: unknown) => void
}

type ScopeOwner = {
	scope: string | null
	identity: string | null | undefined
	isLoading: boolean
	isAuthenticated: boolean
	errorHandler: { current: KitScopeProps['onError'] }
	reportedConflict?: Error
	reportedOpening?: { operation: Promise<void>; cause: Error }
}

type ScopeCommit = {
	owners: Set<ScopeOwner>
	scope: string | null
	identity: string | null | undefined
	waiting: boolean
	initial: boolean
	target?: string | null
	confirmed?: boolean
	operation?: Promise<void>
	pending?: object
	conflict?: Error
	failed?: boolean
	warning?: ReturnType<typeof setTimeout>
}

// Preserve the identity fence and shared open across component replacement.
const scopes = new WeakMap<KitScopeProps['kit'], ScopeCommit>()

/** Drive a module-level kit from Convex's confirmed auth context. Renders nothing. */
export function KitScope({ kit, scope, identity, onError }: KitScopeProps) {
	const { isLoading, isAuthenticated } = useConvexAuth()
	const errorHandler = useRef(onError)
	useLayoutEffect(() => {
		errorHandler.current = onError
	}, [onError])
	useEffect(() => {
		const off = kit.subscribeScopeErrors?.((cause) => {
			const current = scopes.get(kit)
			if (current) current.failed = true
			const operation = current?.operation
			if (operation) owner.current.reportedOpening = { operation, cause }
			// Engine retirement owns row fencing and retained storage-failure state.
			const retired = 'code' in cause && cause.code === 'SCOPE_RETIRED'
			if (current && current.target !== null && !retired) {
				current.target = null
				current.operation = undefined
				void kit.setScope(null).catch((cleanup) => reportScopeError(errorHandler.current, cleanup))
			}
			reportScopeError(errorHandler.current, cause)
		})
		return () => off?.()
	}, [kit])
	const owner = useRef<ScopeOwner>({ scope, identity, isLoading, isAuthenticated, errorHandler })
	useEffect(() => {
		let current = scopes.get(kit)
		if (!current) {
			current = {
				owners: new Set(),
				scope,
				identity,
				waiting: false,
				initial: scope !== null && kit.initialScope === scope,
			}
			scopes.set(kit, current)
		}
		Object.assign(owner.current, { scope, identity, isLoading, isAuthenticated })
		current.owners.add(owner.current)
		current.pending = undefined
		reconcileScope(kit, current)
	}, [kit, scope, identity, isLoading, isAuthenticated])
	useEffect(() => {
		const mountedOwner = owner.current
		return () => {
			const current = scopes.get(kit)
			if (!current) return
			current.owners.delete(mountedOwner)
			const pending = {}
			current.pending = pending
			queueMicrotask(() => {
				if (current.pending !== pending) return
				current.pending = undefined
				if (current.owners.size) {
					reconcileScope(kit, current)
					return
				}
				clearTimeout(current.warning)
				current.conflict = undefined
				current.failed = false
				current.initial = current.scope !== null && kit.initialScope === current.scope
				requestScope(kit, current, null, true)
			})
		}
	}, [kit])
	return null
}

function reconcileScope(kit: KitScopeProps['kit'], current: ScopeCommit) {
	const owners = [...current.owners]
	const first = owners[0]
	if (!first) return
	clearTimeout(current.warning)
	const incompatible = owners.some(
		(owner) => owner.scope !== first.scope || owner.identity !== first.identity,
	)
	if (incompatible) {
		if (!current.conflict) {
			current.conflict = new Error(
				'cvx-kit: incompatible KitScope owners must use the same identity and scope.',
			)
		}
		requestScope(kit, current, null)
		// Coalesce effect replay and same-commit updates before notifying mounted owners.
		const conflict = current.conflict
		queueMicrotask(() => {
			if (current.conflict !== conflict) return
			const unreported = [...current.owners].filter((owner) => owner.reportedConflict !== conflict)
			if (unreported.length && process.env.NODE_ENV !== 'production') console.warn(conflict.message)
			for (const owner of unreported) {
				owner.reportedConflict = conflict
				reportScopeError(owner.errorHandler.current, conflict)
			}
		})
		return
	}
	current.conflict = undefined
	const { scope, identity } = first
	if (current.scope !== scope || current.identity !== identity) current.failed = false
	const confirmed = owners.every((owner) => !owner.isLoading && owner.isAuthenticated)
	// Owners receive the same provider update in separate effects. Keep the initial
	// preview until every matching owner has observed confirmation.
	const loading = owners.some((owner) => owner.isLoading)
	const waiting =
		current.scope !== null &&
		scope !== null &&
		(identity === undefined ? current.scope !== scope : current.identity !== identity)
			? true
			: current.waiting
	const initial =
		current.initial && current.scope === scope && current.identity === identity && loading
	current.scope = scope
	current.identity = identity
	current.waiting = waiting && confirmed
	current.initial = initial
	// An automatic opening failure can precede the provider's confirmation effect.
	// That effect observes the failure; it must not silently start another opening.
	const target = initial || (confirmed && !waiting) ? scope : null
	if (current.failed && target !== null) return
	if (target === null) current.failed = false
	if (process.env.NODE_ENV !== 'production' && waiting && confirmed) {
		current.warning = setTimeout(
			() =>
				console.warn(
					'cvx-kit: KitScope is waiting for a fresh Convex identity confirmation. Change fetchAccessToken identity when switching viewer/organisation; use identity only for the token viewer/organisation, not query-derived grants.',
				),
			3000,
		)
	}
	requestScope(kit, current, target, false, confirmed)
}

function requestScope(
	kit: KitScopeProps['kit'],
	current: ScopeCommit,
	target: string | null,
	force = false,
	confirmed = false,
) {
	if (!force && current.target === target && current.confirmed === confirmed && current.operation)
		return
	current.target = target
	current.confirmed = confirmed
	const operation = kit.setScope(target)
	current.operation = operation
	void operation.catch((cause) => {
		if (current.operation !== operation || !current.owners.size) return
		current.failed ||= confirmed
		// A failed shared open must not leave the previous or partial scope visible.
		current.target = null
		current.operation = undefined
		void kit.setScope(null).catch((cleanup) => {
			for (const owner of current.owners) reportScopeError(owner.errorHandler.current, cleanup)
		})
		for (const owner of current.owners) {
			const reported = owner.reportedOpening
			if (
				reported?.operation === operation &&
				(reported.cause === cause ||
					(!(cause instanceof Error) && reported.cause.message === String(cause)))
			)
				continue
			reportScopeError(owner.errorHandler.current, cause)
		}
	})
}

function reportScopeError(handler: KitScopeProps['onError'], cause: unknown) {
	cause = normalizeError(cause, 'PERSISTENCE_FAILED', 'Scope storage operation failed')
	if (handler) handler(cause)
	else if (process.env.NODE_ENV !== 'production')
		console.error(
			'cvx-kit: KitScope could not open the scope; retry setScope after resolving the cause.',
			cause,
		)
}
