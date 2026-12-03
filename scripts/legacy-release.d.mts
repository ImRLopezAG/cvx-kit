/** Extract an integrity-pinned historical npm release into disposable storage. */
export function extractPublishedRelease(
	version: string,
	options?: { cacheDir?: string; sources?: boolean },
): { root: string; integrity: string; cleanup: () => void }
