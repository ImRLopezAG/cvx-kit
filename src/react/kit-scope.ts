import { useEffect, useLayoutEffect, useRef } from 'react'
import { useConvexAuth } from 'convex/react'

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

type ScopeCommit = {
	kit: KitScopeProps['kit']
	scope: string | null
	identity: string | null | undefined
	waiting: boolean
	initial: boolean
	target: string | null
	operation?: Promise<void>
	pending?: object
}

// Preserve the identity fence across component replacement, for the lifetime of the kit.
const scopes = new WeakMap<KitScopeProps['kit'], ScopeCommit>()

/** Drive a module-level kit from Convex's confirmed auth context. Renders nothing. */
export function KitScope({ kit, scope, identity, onError }: KitScopeProps) {
	const { isLoading, isAuthenticated } = useConvexAuth()
	const errorHandler = useRef(onError)
	useLayoutEffect(() => {
		errorHandler.current = onError
	}, [onError])
	useEffect(() => {
		const off = kit.subscribeScopeErrors?.((cause) => reportScopeError(errorHandler.current, cause))
		return () => off?.()
	}, [kit])
	const committed = useRef<ScopeCommit>({
		kit,
		scope,
		identity,
		waiting: false,
		initial: scope !== null && kit.initialScope === scope,
		target: null,
	})
	useEffect(() => {
		const previous = scopes.get(kit) ?? committed.current
		const remounting = previous.pending !== undefined
		previous.pending = undefined
		const waiting =
			previous.kit === kit &&
			previous.scope !== null &&
			scope !== null &&
			(identity === undefined ? previous.scope !== scope : previous.identity !== identity)
				? true
				: previous.kit === kit && previous.waiting
		const confirmed = !isLoading && isAuthenticated
		const initial =
			previous.initial &&
			previous.kit === kit &&
			previous.scope === scope &&
			previous.identity === identity &&
			isLoading
		const target = initial || (confirmed && !waiting) ? scope : null
		const unchanged =
			remounting &&
			previous.scope === scope &&
			previous.identity === identity &&
			previous.target === target
		const current: ScopeCommit = {
			kit,
			scope,
			identity,
			waiting: waiting && confirmed,
			initial,
			target,
		}
		committed.current = current
		scopes.set(kit, current)
		let active = true
		const warning =
			process.env.NODE_ENV !== 'production' && waiting && confirmed
				? setTimeout(
						() =>
							console.warn(
								'cvx-kit: KitScope is waiting for a fresh Convex identity confirmation. Change fetchAccessToken identity when switching viewer/organisation; use identity only for the token viewer/organisation, not query-derived grants.',
							),
						3000,
					)
				: undefined
		current.operation = (unchanged ? previous.operation : undefined) ?? kit.setScope(target)
		void current.operation.catch((cause) => {
			if (!active) return
			// A failed open must not leave the previous or partially opened scope visible.
			current.target = null
			void kit.setScope(null).catch(() => {})
			reportScopeError(errorHandler.current, cause)
		})
		return () => {
			active = false
			clearTimeout(warning)
		}
	}, [kit, scope, identity, isLoading, isAuthenticated])
	useEffect(
		() => () => {
			const current = scopes.get(kit)
			if (!current) return
			const pending = {}
			current.pending = pending
			queueMicrotask(() => {
				if (current.pending !== pending) return
				current.pending = undefined
				current.initial = current.scope !== null && kit.initialScope === current.scope
				current.target = null
				void kit.setScope(null).catch(() => {})
			})
		},
		[kit],
	)
	return null
}

function reportScopeError(handler: KitScopeProps['onError'], cause: unknown) {
	if (handler) handler(cause)
	else if (process.env.NODE_ENV !== 'production')
		console.error(
			'cvx-kit: KitScope could not open the scope; retry setScope after resolving the cause.',
			cause,
		)
}
