import { Effect } from 'effect'
import type { Value } from 'convex/values'
import type { SyncEngineContext, SyncEngineEnvelope, SyncEngineScope } from '../../sync/server'
import { prepare } from '../../sync/server-ledger'

/** Keep the command's typed failures and services in the caller's Effect runtime and transaction. */
export function applySyncEngineEffect<Result, Error, Services>(
	ctx: SyncEngineContext,
	envelope: SyncEngineEnvelope | undefined,
	command: Effect.Effect<Result, Error, Services>,
	options: {
		scope?: SyncEngineScope
		scopeFirst?: boolean
		args?: Readonly<Record<string, Value>>
		retainResults?: boolean
	} = {},
): Effect.Effect<Result, Error, Services> {
	return Effect.promise(() =>
		prepare(ctx, envelope, options.scope ?? {}, options.scopeFirst, options),
	).pipe(
		Effect.flatMap((commit) =>
			command.pipe(Effect.tap((result) => Effect.promise(() => commit(result)))),
		),
	)
}
