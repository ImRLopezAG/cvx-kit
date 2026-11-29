import type { SyncPersistence, MarkerVersion } from './persistence'
/** A session acknowledges only a marker generation it observed or created. */
export function ownedMarkers(driver: SyncPersistence, scope: string) {
	const versions = new Map<string | null, string>()
	const recordings = new Map<string | null, Promise<void | MarkerVersion[]>>()
	let initial: Promise<MarkerVersion[]> | undefined
	function observe() {
		initial ??= driver.markerVersions(scope).then(
			(observed) => {
				for (const marker of observed)
					if (!versions.has(marker.key)) versions.set(marker.key, marker.generation)
				return observed
			},
			(error) => {
				initial = undefined
				throw error
			},
		)
		return initial
	}
	void observe().catch(() => {})
	return {
		async pending() {
			const [keys] = await Promise.all([driver.pending(scope), observe()])
			return keys
		},
		async mark(...keys: (string | null)[]) {
			const recording = driver.mark(scope, ...keys)
			for (const key of keys) recordings.set(key, recording)
			const receipt = await recording
			for (const marker of receipt ?? []) versions.set(marker.key, marker.generation)
		},
		/** Freeze the receipt when a grant arrives, before queued recovery can change ownership. */
		acknowledgement(key: string | null) {
			const recording = recordings.get(key)
			const observed = versions.get(key)
			const loading = initial
			const expected = recording
				? recording.then(
						(receipt) => receipt?.find((marker) => marker.key === key)?.generation ?? null,
						() => null,
					)
				: observed !== undefined
					? Promise.resolve(observed)
					: (loading ?? Promise.resolve([])).then(
							(markers) => markers.find((marker) => marker.key === key)?.generation ?? null,
							() => null,
						)
			return async () => {
				await driver.unmark(scope, key, await expected)
			}
		},
		async unmark(key: string | null) {
			await driver.unmark(scope, key, versions.get(key) ?? null)
			versions.delete(key)
		},
	}
}
