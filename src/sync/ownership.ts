import type { SyncPersistence, MarkerVersion } from './persistence'
/** A session acknowledges only a marker generation it observed or created. */
export function ownedMarkers(driver: SyncPersistence, scope: string) {
	const versions = new Map<string | null, string>()
	let initial: Promise<MarkerVersion[]> | undefined = driver.markerVersions(scope)
	void initial?.catch(() => {})
	return {
		async pending() {
			if (!initial) initial = driver.markerVersions(scope)
			let observed: Awaited<typeof initial>
			let keys: (string | null)[]
			try {
				;[keys, observed] = await Promise.all([driver.pending(scope), initial])
			} catch (error) {
				initial = undefined
				throw error
			}
			for (const marker of observed ?? [])
				if (!versions.has(marker.key)) versions.set(marker.key, marker.generation)
			return keys
		},
		async mark(...keys: (string | null)[]) {
			const receipt = await driver.mark(scope, ...keys)
			for (const marker of receipt ?? []) versions.set(marker.key, marker.generation)
		},
		async unmark(key: string | null) {
			await driver.unmark(scope, key, versions.get(key) ?? null)
			versions.delete(key)
		},
	}
}
