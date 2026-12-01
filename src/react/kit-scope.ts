import { useEffect, useRef } from 'react'
import { useConvexAuth } from 'convex/react'

export type KitScopeProps = {
	kit: { setScope(scope: string | null): Promise<void>; readonly initialScope?: string | null }
	scope: string | null
	/** Token viewer/organisation identity, excluding query-derived grants. */
	identity?: string | null
	/** Report scope-open failures after requesting that the kit enter pending. */
	onError?: (cause: unknown) => void
}

/** Drive a module-level kit from Convex's confirmed auth context. Renders nothing. */
export function KitScope({ kit, scope, identity, onError }: KitScopeProps) {
	const { isLoading, isAuthenticated } = useConvexAuth()
	const committed = useRef({
		kit,
		scope,
		identity,
		waiting: false,
		initial: scope !== null && kit.initialScope === scope,
	})
	useEffect(() => {
		const previous = committed.current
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
		committed.current = { kit, scope, identity, waiting: waiting && confirmed, initial }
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
		void kit.setScope(initial || (confirmed && !waiting) ? scope : null).catch((cause) => {
			if (!active) return
			// A failed open must not leave the previous or partially opened scope visible.
			void kit.setScope(null).catch(() => {})
			if (onError) onError(cause)
			else if (process.env.NODE_ENV !== 'production')
				console.error('cvx-kit: KitScope could not open the scope; staying pending.', cause)
		})
		return () => {
			active = false
			clearTimeout(warning)
		}
	}, [kit, scope, identity, isLoading, isAuthenticated, onError])
	useEffect(
		() => () => {
			void kit.setScope(null).catch(() => {})
		},
		[kit],
	)
	return null
}
