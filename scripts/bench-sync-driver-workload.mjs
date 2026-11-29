export function driverWorkload(api, driver, count, open) {
	const scope = 'driver-benchmark'
	const rows = Array.from({ length: count }, (_, i) => ({
		_id: String(i),
		name: 'Row ' + i,
		value: i,
	}))
	const bytes = JSON.stringify(rows)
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
	const key = JSON.stringify([1, scope, 'list', 'bench:list', '1', '', '', '{}', true])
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
				const session = api.createSync({ client, scope, persistence: driver })
				const source = session.list('bench:list', {})
				const release = source.utils.retain()
				await source.preload()
				const elapsed = performance.now() - start
				if (source.toArray.length !== count || source.utils.getState().status !== 'historical')
					throw new Error('Warm restore did not show saved rows')
				release()
				await session.close()
				return elapsed
			} else throw new Error('Unknown benchmark operation')
			return performance.now() - start
		},
	}
}
