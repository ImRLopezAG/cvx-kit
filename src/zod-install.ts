/** Explicit installation of the Mini conversion method. Importing this module is pure. */
import { KSchema } from './k/schema'
import type { KType } from './k/types'
import { toZod, type KZod } from './zod-core'

declare global {
	interface CvxKitSchemaMethods {
		/** Convert to Zod Mini. Requires calling installZod or importing cvx-kit/zod. */
		toZod<S extends KType>(this: S): KZod<S>
	}
}

/** Install Mini conversion for existing and future schemas; repeated calls preserve method identity. */
export function installZod(): void {
	if (Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod')?.value === toZodMethod) return
	Object.defineProperty(KSchema.prototype, 'toZod', {
		value: toZodMethod,
		writable: true,
		configurable: true,
	})
}

function toZodMethod<S extends KType>(this: S): KZod<S> {
	return toZod(this)
}
