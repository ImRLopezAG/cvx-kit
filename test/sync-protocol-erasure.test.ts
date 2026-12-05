// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { protocolFixture } from './fixture-sync/protocol-fixture'
import { openedScopeRegistry } from '../src/sync/opened-scopes'
// Each erasure entry point runs on every adapter; each marker shape runs through the explicit
// entry point, since all three entry points share the marker check.
const cases = (['browser', 'node', 'expo'] as const).flatMap((kind) => [
	...(['explicit', 'retire', 'otherScopes'] as const).map((method) => ({
		kind,
		method,
		protocol: 999 as const,
	})),
	...([undefined, 'future'] as const).map((protocol) => ({
		kind,
		method: 'explicit' as const,
		protocol,
	})),
])
for (const { kind, method, protocol } of cases)
	test(`${kind}: ${method} erases every scope under protocol ${String(protocol)}`, async () => {
		const f = await protocolFixture(kind),
			a = f.adapter
		const registry = openedScopeRegistry({ adapter: a, deployment: 'dep' })
		try {
			for (const scope of ['A', 'B']) {
				await a.write(scope, 'private', 'secret-' + scope)
				await registry.register(scope)
				await a.outbox!(scope, (s) => {
					s.entries.push({
						id: 'private-' + scope,
						name: 'x:write',
						args: '{"secret":true}',
						fingerprint: 'x',
						createdAt: 1,
					})
				})
			}
			if (f.sql)
				f.sql.exec(
					"CREATE TABLE cvx_sync_future (private TEXT); INSERT INTO cvx_sync_future VALUES('secret'); CREATE TABLE host_data (kept TEXT); INSERT INTO host_data VALUES('kept')",
				)
			await f.marker(protocol)
			const result =
				method === 'explicit'
					? await a.eraseIncompatibleStorage!()
					: method === 'retire'
						? await a.scopeRegistry!.transition('A', 'retire')
						: await registry.purgeOtherScopes({ keep: 'B' })
			expect(result).toMatchObject({ code: 'STORAGE_ERASED', storageErased: true })
			for (const scope of ['A', 'B']) {
				await expect(a.read(scope, 'private')).rejects.toMatchObject({
					code: 'STORAGE_UNAVAILABLE',
				})
				await expect(
					a.outbox!(scope, () => {
						throw Error('must not read')
					}),
				).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
			}
			if (f.sql) {
				expect(
					f.sql
						.prepare(
							"SELECT name FROM sqlite_master WHERE name='cvx_sync' OR name GLOB 'cvx_sync_*'",
						)
						.all(),
				).toEqual([])
				expect(f.sql.prepare('SELECT kept FROM host_data').get()?.kept).toBe('kept')
			} else expect(await f.erased()).toBe(true)
		} finally {
			registry.close()
			await f.close()
		}
	})

for (const kind of ['browser', 'node', 'expo'] as const)
	test(`${kind}: public kit purge erases incompatible storage and returns its receipt`, async () => {
		const f = await protocolFixture(kind)
		const { createKit } = await import('../src/sync')
		const kit = createKit({
			scope: 'A',
			adapter: f.adapter,
			// SAFETY: this idle fixture never subscribes; the stub supplies the declared client methods.
			client: {
				onUpdate() {
					const stop = () => {}
					return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [] })
				},
				connectionState: () => ({ isWebSocketConnected: false }),
				mutation: async () => null,
			} as import('../src/sync').KitClient,
		})
		try {
			await f.adapter.write('A', 'private', 'secret')
			await f.marker(999)
			await expect(kit.purge()).resolves.toMatchObject({
				code: 'STORAGE_ERASED',
				storageErased: true,
			})
			if (f.sql)
				expect(
					f.sql
						.prepare(
							"SELECT name FROM sqlite_master WHERE name='cvx_sync' OR name GLOB 'cvx_sync_*'",
						)
						.all(),
				).toEqual([])
			else expect(await f.erased()).toBe(true)
		} finally {
			await kit.close().catch(() => {})
			await f.close()
		}
	})
