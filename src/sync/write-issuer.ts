/** Issuer ownership survives socket/session replacement, but ends with its realm. */
const local = new Set<string>()
export async function acquireWriteIssuer(id: string): Promise<(() => void) | undefined> {
	const locks = globalThis.navigator?.locks
	if (locks) {
		return new Promise((resolve, reject) => {
			void locks
				.request(`cvx-kit:write:${id}`, { ifAvailable: true }, async (lock) => {
					if (!lock) {
						resolve(undefined)
						return
					}
					await new Promise<void>((release) => {
						resolve(release)
					})
				})
				.catch(reject)
		})
	}
	// Non-browser hosts coordinate native callers within this JavaScript process.
	if (local.has(id)) return undefined
	local.add(id)
	return () => {
		local.delete(id)
	}
}
