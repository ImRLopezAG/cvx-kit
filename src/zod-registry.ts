import { registry } from 'zod/mini'

/** Metadata recorded on each converted id schema. */
export type KZodIdMeta = { tableName: string }

/** Shared across Mini, classic, pure and legacy conversion entries. */
export const kZodIds = registry<KZodIdMeta>()
