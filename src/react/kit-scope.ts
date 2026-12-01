import { useEffect, useRef, useState } from 'react'
import { useConvexAuth } from 'convex/react'

export type KitScopeProps = {
	kit: { setScope(scope: string | null): Promise<void>; readonly initialScope?: string | null }
	scope: string | null
}

/** Drive a module-level kit from Convex's confirmed auth context. Renders nothing. */
export function KitScope({ kit, scope }: KitScopeProps) {
	const { isLoading, isAuthenticated } = useConvexAuth()
	const committed = useRef({
		kit,
		scope,
		waiting: false,
		initial: scope !== null && kit.initialScope === scope,
	})
	const [failure, setFailure] = useState<{ cause: unknown } | null>(null)
	useEffect(() => {
		const previous = committed.current
		const waiting =
			previous.kit === kit && previous.scope !== null && scope !== null && previous.scope !== scope
				? true
				: previous.kit === kit && previous.waiting
		const confirmed = !isLoading && isAuthenticated
		const initial =
			previous.initial && previous.kit === kit && previous.scope === scope && isLoading
		committed.current = { kit, scope, waiting: waiting && confirmed, initial }
		let active = true
		void kit.setScope(initial || (confirmed && !waiting) ? scope : null).catch((cause) => {
			if (active) setFailure({ cause })
		})
		return () => {
			active = false
		}
	}, [kit, scope, isLoading, isAuthenticated])
	useEffect(
		() => () => {
			void kit.setScope(null).catch(() => {})
		},
		[kit],
	)
	if (failure) throw failure.cause
	return null
}
