// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb'
import { makeFunctionReference } from 'convex/server'
import { expect, test } from 'vite-plus/test'
import { createSync, createMemoryPersistence } from '../src/sync'
import { createNodeSQLitePersistence } from '../src/sync/node'
import { createBrowserPersistence } from '../src/sync/browser'
import { createExpoSQLitePersistence } from '../src/sync/expo'
import { createMemoryInvalidationChannel } from '../src/sync/channel'
import { refusalIdentity } from '../src/sync/refusal'
import { sqliteShim } from './fixture-sync/sqlite-shim'

for (const kind of ['memory', 'node', 'indexeddb', 'expo'] as const)
	for (const origin of ['local', 'peer'] as const)
		test(`${kind}: ${origin} recovery cannot acknowledge a newer peer refusal`, async () => {
			const db = kind === 'expo' ? sqliteShim() : undefined
			const driver =
				kind === 'memory'
					? createMemoryPersistence()
					: kind === 'node'
						? createNodeSQLitePersistence(':memory:')
						: kind === 'indexeddb'
							? await createBrowserPersistence({
									indexedDB: new IDBFactory(),
									channel: createMemoryInvalidationChannel(),
								})
							: await createExpoSQLitePersistence(db!)
			const key = refusalIdentity('s', 'tasks:list', {})
			await driver.mark('s', key)
			let release!: () => void, captured!: () => void
			const gate = new Promise<void>((r) => {
					release = r
				}),
				capture = new Promise<void>((r) => {
					captured = r
				})
			let first = true,
				failures = 1
			let send!: (rows: { _id: string }[]) => void, refuse!: (error: Error) => void
			const sync = createSync({
				scope: 's',
				persistence: {
					...driver,
					pending: async (scope) => {
						const keys = await driver.pending(scope)
						if (first) {
							first = false
							captured()
							await gate
						}
						return keys
					},
					entries: async (scope) => {
						if (failures-- > 0) throw new Error('storage unavailable')
						return driver.entries(scope)
					},
				},
				client: {
					onUpdate(_ref, _args, receive, error) {
						send = receive
						refuse = error!
						const release = () => {}
						return Object.assign(release, {
							unsubscribe: release,
							getCurrentValue: () => undefined,
						})
					},
				},
			})
			const ref = makeFunctionReference<'query', {}, { _id: string }[]>('tasks:list')
			let rows = sync.list(ref, {})
			void rows.preload().catch(() => {})
			await capture
			if (origin === 'local') {
				refuse(new Error('Access refused'))
				await new Promise((r) => setTimeout(r, 0))
				rows = sync.list(ref, {})
				void rows.preload().catch(() => {})
			}
			send([{ _id: 'older-answer' }])
			const newer = await driver.mark('s', key)
			release()
			await rows.utils.awaitSync().catch(() => {})
			await sync.retryInvalidations()
			await rows.utils.awaitSync().catch(() => {})
			expect(await driver.markerVersions('s')).toEqual(newer)
			expect(await driver.entries('s')).toEqual([])
			await sync.close()
			if ('close' in driver) {
				// SAFETY: both closable platform drivers expose this async lifecycle.
				await (driver.close as () => Promise<void>)()
			}
			await db?.closeAsync()
		})
test.each(['memory', 'node', 'indexeddb', 'expo'] as const)(
	'a fresh grant after failed generation loading can acknowledge the recovered marker: %s',
	async (kind) => {
		const db = kind === 'expo' ? sqliteShim() : undefined
		const driver =
				kind === 'memory'
					? createMemoryPersistence()
					: kind === 'node'
						? createNodeSQLitePersistence(':memory:')
						: kind === 'indexeddb'
							? await createBrowserPersistence({
									indexedDB: new IDBFactory(),
									channel: createMemoryInvalidationChannel(),
								})
							: await createExpoSQLitePersistence(db!),
			key = refusalIdentity('s', 'tasks:list', {})
		await driver.mark('s', key)
		let fail = true,
			send!: (rows: { _id: string }[]) => void
		const sync = createSync({
			scope: 's',
			persistence: {
				...driver,
				async markerVersions(scope) {
					if (fail) throw new Error('generation load unavailable')
					return driver.markerVersions(scope)
				},
			},
			client: {
				onUpdate(_r, _a, receive) {
					send = receive
					const release = () => {}
					return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
				},
			},
		})
		const rows = sync.list(makeFunctionReference<'query', {}, { _id: string }[]>('tasks:list'), {})
		void rows.preload().catch(() => {})
		await new Promise((r) => setTimeout(r, 0))
		send([{ _id: 'before-recovery' }])
		await rows.utils.awaitSync().catch(() => {})
		fail = false
		await sync.retryInvalidations()
		expect(await driver.pending('s')).toEqual([key])
		expect(await driver.entries('s')).toEqual([])
		send([{ _id: 'fresh-grant' }])
		await rows.utils.awaitSync()
		expect(await driver.pending('s')).toEqual([])
		expect((await driver.entries('s')).length).toBe(1)
		await sync.close()
		if ('close' in driver) {
			// SAFETY: the two closable platform drivers share this lifecycle signature.
			await (driver.close as () => Promise<void>)()
		}
		await db?.closeAsync()
	},
)
