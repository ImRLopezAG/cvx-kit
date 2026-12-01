// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', {}, { _id: string }[]>('prepare:rows')
const tick = () => new Promise((resolve) => setImmediate(resolve))
test.each(storageKinds)(
	'%s beforeScope finishes before initial storage access and publication',
	async (kind) => {
		const fixture = await testStorage(kind)
		let release!: () => void
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const prepare = vi.fn(() => held)
		const pending = vi.spyOn(fixture.store, 'pending')
		const kit = createKit({
			scope: 'a',
			adapter: fixture.store,
			beforeScope: prepare,
			client: {
				onUpdate(_ref, _args, receive) {
					queueMicrotask(() => receive([{ _id: 'server' }]))
					const stop = () => {}
					return Object.assign(stop, {
						unsubscribe: stop,
						getCurrentValue: () => [{ _id: 'server' }],
					})
				},
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		const loading = rows.preload()
		try {
			await tick()
			expect(prepare).toHaveBeenCalledWith('a')
			expect(pending).not.toHaveBeenCalled()
			expect(rows.toArray).toEqual([])
			release()
			await loading
			expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
		} finally {
			release()
			await kit.close()
			await fixture.cleanup()
		}
	},
)
test.each(storageKinds)(
	'%s rejected scope preparation prevents opening and can be retried',
	async (kind) => {
		const fixture = await testStorage(kind)
		let fail = true
		const opened = vi.spyOn(fixture.store, 'read')
		const kit = createKit({
			scope: null,
			adapter: fixture.store,
			beforeScope: () => {
				if (fail) throw new Error('Another tab signed in; resolve sign-in')
			},
			client: {
				onUpdate(_r, _a, receive) {
					queueMicrotask(() => receive([{ _id: 'server' }]))
					const stop = () => {}
					return Object.assign(stop, {
						unsubscribe: stop,
						getCurrentValue: () => [{ _id: 'server' }],
					})
				},
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		await rows.preload()
		try {
			await expect(kit.setScope('a')).rejects.toThrow('resolve sign-in')
			expect(opened).not.toHaveBeenCalled()
			expect(rows.toArray).toEqual([])
			fail = false
			await kit.setScope('a')
			await rows.utils.awaitSync()
			expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
		} finally {
			await kit.close()
			await fixture.cleanup()
		}
	},
)
