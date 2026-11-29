/** A snapshot is one encoded Convex result, including all page metadata.
 * Operations must be atomic and ordered per driver instance. Scope is an opaque namespace.
 * A resolved write must survive reopening a durable driver. Purge removes only its scope.
 */
export interface SyncPersistence {
	read(scope: string, key: string): Promise<string | undefined>
	write(scope: string, key: string, snapshot: string): Promise<void>
	remove(scope: string, key: string): Promise<void>
	purge(scope: string): Promise<void>
}

/** Memory-only storage. Reuse the instance to restore across sessions. */
export function createMemoryPersistence(): SyncPersistence {
	const scopes = new Map<string, Map<string, string>>()
	return {
		async read(scope, key) {
			return scopes.get(scope)?.get(key)
		},
		async write(scope, key, snapshot) {
			let entries = scopes.get(scope)
			if (!entries) {
				entries = new Map()
				scopes.set(scope, entries)
			}
			entries.set(key, snapshot)
		},
		async remove(scope, key) {
			scopes.get(scope)?.delete(key)
		},
		async purge(scope) {
			scopes.delete(scope)
		},
	}
}

/** Run against a disposable store. Throws when a driver violates the contract. */
export async function checkPersistence(driver: SyncPersistence): Promise<void> {
	const scope = 'cvx-kit/conformance/' + crypto.randomUUID()
	const other = scope + '/other'
	const envelope = '{"page":[],"continueCursor":"","isDone":true,"splitCursor":null}'
	try {
		equal(await driver.read(scope, 'page'), undefined)
		await driver.write(scope, 'page', envelope)
		equal(await driver.read(scope, 'page'), envelope)
		equal(await driver.read(other, 'page'), undefined)
		// Drivers store opaque bytes; resource validation belongs to the sync client.
		await driver.write(scope, 'corrupt', '42')
		equal(await driver.read(scope, 'corrupt'), '42')
		await driver.remove(scope, 'corrupt')
		equal(await driver.read(scope, 'corrupt'), undefined)
		await driver.write(other, 'page', 'other')
		await driver.write(scope, 'page', 'replacement')
		equal(await driver.read(scope, 'page'), 'replacement')
		await driver.remove(scope, 'page')
		equal(await driver.read(scope, 'page'), undefined)
		await driver.write(scope, 'page', envelope)
		await driver.write(scope, 'another', 'second')
		await driver.purge(scope)
		equal(await driver.read(scope, 'page'), undefined)
		equal(await driver.read(scope, 'another'), undefined)
		equal(await driver.read(other, 'page'), 'other')
	} finally {
		await driver.purge(scope)
		await driver.purge(other)
	}
}

function equal(actual: string | undefined, expected: string | undefined) {
	if (actual !== expected) throw new Error('Persistence contract failed')
}
