/** Legacy classic entry also installs the Mini schema method through the legacy entry. */
import './zod'

// oxlint-disable-next-line cvx/no-internal-reexports -- this public Zod subpath facade preserves the shared conversion and registry bindings.
export { toZod } from './zod-classic-core'
