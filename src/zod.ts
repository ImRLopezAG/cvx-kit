/** Legacy Zod Mini entry: importing it installs the schema method. */
import { installZod } from './zod-install'
import './zod-install'

export {
	toZod,
	toZodWithFactory,
	kZodIds,
	type KZod,
	type KClassicZod,
	type KZodIdMeta,
} from './zod-core'

installZod()
