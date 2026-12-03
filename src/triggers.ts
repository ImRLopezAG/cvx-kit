import { Triggers, type Change, type Trigger } from 'convex-helpers/server/triggers'
import type { GenericDataModel, GenericMutationCtx, TableNamesInDataModel } from 'convex/server'
import { customCtx } from 'convex-helpers/server/customFunctions'
import { k } from './k'

export { Triggers }
export type { Change, Trigger }

/**
 * One application-wide mutation interceptor registry. Pass it to
 * createAuthFunctions({ triggers }) so every authMutation/roleMutation/
 * systemMutation runs writes through it — trigger enforcement becomes
 * structural, not a convention.
 */
export function createTriggers<DataModel extends GenericDataModel>(): Triggers<DataModel> {
	return new Triggers<DataModel>()
}

/** Customize kCustomMutation/customMutation with this component's trigger registry. */
export function triggerContext<DataModel extends GenericDataModel>(triggers: Triggers<DataModel>) {
	return customCtx((ctx: GenericMutationCtx<DataModel>) => ({ db: triggers.wrapDB(ctx).db }))
}

/**
 * Marks tables as append-only evidence tables: inserts pass, every update or
 * delete throws. The ontology pattern for votes/history/audit-style tables.
 */
export function appendOnly<DataModel extends GenericDataModel>(
	triggers: Triggers<DataModel>,
	...tables: readonly TableNamesInDataModel<DataModel>[]
) {
	for (const table of tables) {
		triggers.register(table, async (_ctx, change) => {
			if (change.operation !== 'insert') {
				throw new Error(`${table} is append-only`)
			}
		})
	}
}

/** Forbids hard deletes on the given tables (soft-delete discipline). */
export function noDelete<DataModel extends GenericDataModel>(
	triggers: Triggers<DataModel>,
	...tables: readonly TableNamesInDataModel<DataModel>[]
) {
	for (const table of tables) {
		triggers.register(table, async (_ctx, change) => {
			if (change.operation === 'delete') {
				throw new Error(`${table} rows cannot be deleted`)
			}
		})
	}
}

/**
 * Post-image tenant invariant for tenantTable rows. Row-level security
 * authorizes a modification against the PRE-image, so ownership must also be
 * enforced against the post-image: inserts must carry a tenant, and updates
 * may never reassign it. Register for every tenant table (same registry that
 * drives createTenantRules).
 */
export function tenantOwnership<DataModel extends GenericDataModel>(
	triggers: Triggers<DataModel>,
	...tables: readonly TableNamesInDataModel<DataModel>[]
) {
	for (const table of tables) {
		triggers.register(table, async (_ctx, change) => {
			if (change.operation === 'insert') {
				const ownership = tenantDocument.safeParse(change.newDoc)
				if (!ownership.success) {
					throw new Error(`${table} rows require a tenant`)
				}
				return
			}
			if (change.operation === 'update') {
				const previous = change.oldDoc
				const current = change.newDoc
				if (previous.tenant !== current.tenant) {
					throw new Error(`${table} tenant ownership cannot be reassigned`)
				}
			}
		})
	}
}

/**
 * Maintains the kit tables' opinionated lifecycle timestamps: createdAt and
 * updatedAt on insert, updatedAt on every update. archivedAt stays under
 * application control. Register once per table; writes made through the
 * auth constructors keep these fields correct automatically.
 */
export function timestamps<DataModel extends GenericDataModel>(
	triggers: Triggers<DataModel>,
	...tables: readonly TableNamesInDataModel<DataModel>[]
) {
	for (const table of tables) {
		triggers.register(table, async (ctx, change) => {
			if (change.operation === 'delete') return
			const now = Date.now()
			if (change.operation === 'insert') {
				const document = change.newDoc
				if (document.createdAt === undefined) {
					// SAFETY: registration requires the kit tables' lifecycle fields; Convex validates this numeric timestamp patch.
					await ctx.innerDb.patch(change.id, {
						createdAt: now,
						updatedAt: now,
					} as never)
				}
				return
			}
			const previous = change.oldDoc
			const current = change.newDoc
			// A write that already moved updatedAt (including our own patch)
			// is left alone — this is the recursion guard.
			if (current.updatedAt === previous.updatedAt) {
				// SAFETY: registration requires the kit tables' lifecycle fields; Convex validates this numeric timestamp patch.
				await ctx.innerDb.patch(change.id, { updatedAt: now } as never)
			}
		})
	}
}

// Strip: the post-image carries every stored field; only the tenant is checked here.
const tenantDocument = /*#__PURE__*/ (() => k.object({ tenant: k.string().min(1) }).strip())()
