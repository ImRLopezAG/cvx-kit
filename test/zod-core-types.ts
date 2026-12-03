import type { GenericId } from 'convex/values'
import { z } from 'zod'
import { k } from '../src/k'
import { toZod, type KZod, type KClassicZod, type KZodIdMeta } from '../src/zod-core'
import { toZod as toClassicZod } from '../src/zod-classic-core'

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T

const task = k.object({ owner: k.id('users'), status: k.enum(['open', 'done']).default('open') })
const source = k.string().transform((value) => value.length)
const mini = toZod(task)
const transformed = toZod(source)
const classic = toClassicZod(source)
const injected = toZod(source, { zod: z })
const meta: KZodIdMeta = { tableName: 'users' }
classic.optional()
injected.optional()

const assertions: [
	Assert<Equal<z.input<typeof mini>, k.input<typeof task>>>,
	Assert<Equal<z.output<typeof mini>, k.output<typeof task>>>,
	Assert<Equal<z.output<typeof mini>['owner'], GenericId<'users'>>>,
	Assert<Equal<z.input<typeof transformed>, k.input<typeof source>>>,
	Assert<Equal<z.output<typeof transformed>, k.output<typeof source>>>,
	Assert<Equal<z.input<typeof classic>, k.input<typeof source>>>,
	Assert<Equal<z.output<typeof classic>, k.output<typeof source>>>,
	Assert<Equal<typeof mini, KZod<typeof task>>>,
	Assert<Equal<typeof injected, KClassicZod<typeof source>>>,
] = [true, true, true, true, true, true, true, true, true]
void assertions
void meta
