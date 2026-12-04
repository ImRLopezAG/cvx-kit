export function driverWorkload(api, driver, count, open) {
	const pageSize = count === '4pages' ? 25 : undefined
	count = pageSize ? 100 : count
	const scope = 'driver-benchmark'
	const rows = Array.from({ length: count }, (_, i) => ({
		_id: String(i),
		name: 'Row ' + i,
		value: i,
	}))
	const bytes = JSON.stringify(
		pageSize
			? {
					version: 2,
					pages: Array.from({ length: 4 }, (_, index) => ({
						cursor: index ? String(index * pageSize) : null,
						rows: rows.slice(index * pageSize, (index + 1) * pageSize),
						continueCursor: String((index + 1) * pageSize),
						isDone: index === 3,
					})),
				}
			: rows,
	)
	const policy = () => ({
		now: Date.now(),
		maxEntries: 128,
		maxBytes: 16 * 1024 * 1024,
		maxEntryBytes: 1024 * 1024,
		ttlMs: 7 * 24 * 60 * 60 * 1000,
	})
	const client = {
		onUpdate() {
			return () => {}
		},
	}
	const key = JSON.stringify([
		1,
		scope,
		'collection',
		'bench:list',
		'bench',
		pageSize ?? null,
		'',
		'{}',
		true,
	])
	return {
		async prepare() {
			await driver.write(scope, key, bytes, policy())
		},
		async sample(operation) {
			if (operation === 'open') {
				const start = performance.now()
				const d = await open()
				const elapsed = performance.now() - start
				await d.close?.()
				return elapsed
			}
			if (operation === 'remove' || operation === 'purge')
				await driver.write(scope, key, bytes, policy())
			const start = performance.now()
			if (operation === 'read')
				await driver.read(scope, key, { now: Date.now(), ttlMs: policy().ttlMs })
			else if (operation === 'write') await driver.write(scope, key, bytes, policy())
			else if (operation === 'remove') await driver.remove(scope, key)
			else if (operation === 'purge') await driver.purge(scope)
			else if (operation === 'warmStart') {
				const source = api.kitCollection({
					id: 'bench',
					query: 'bench:list',
					pageSize,
					client,
					scope,
					adapter: driver,
				})
				await source.preload()
				const elapsed = performance.now() - start
				if (source.toArray.length !== count || source.utils.getState().status !== 'historical')
					throw new Error('Warm restore did not show saved rows')
				await source.utils.close()
				return elapsed
			} else throw new Error('Unknown benchmark operation')
			return performance.now() - start
		},
	}
}
