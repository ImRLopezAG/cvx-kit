// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import type { ConvexClient } from 'convex/browser'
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
			expect(prepare).toHaveBeenCalledWith('a', { confirmed: true })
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

const client = {
	onUpdate(
		_ref: Parameters<NonNullable<ConvexClient['onUpdate']>>[0],
		_args: Parameters<NonNullable<ConvexClient['onUpdate']>>[1],
		receive: (value: { _id: string }[]) => void,
	) {
		queueMicrotask(() => receive([{ _id: 'server' }]))
		const stop = () => {}
		return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'server' }] })
	},
}
const settles = <T>(promise: Promise<T>) =>
	Promise.race([
		promise,
		new Promise<never>((_resolve, reject) =>
			setTimeout(() => reject(new Error('lifecycle stayed pending')), 200),
		),
	])
for (const method of ['setScope', 'close', 'purge'] as const)
	test(`beforeScope rejects reentrant ${method} without deadlocking`, async () => {
		let kit: ReturnType<typeof createKit>
		kit = createKit({
			scope: null,
			client,
			beforeScope: async () => {
				if (method === 'purge') await kit.purge()
				else if (method === 'close') await kit.close()
				else await kit.setScope(null)
			},
		})
		try {
			await expect(settles(kit.setScope('a'))).rejects.toThrow(
				'beforeScope must not call kit lifecycle methods',
			)
		} finally {
			void kit.close().catch(() => {})
		}
	})
for (const next of [null, 'b', 'close'] as const)
	test(`outside ${next} supersedes pending preparation without waiting`, async () => {
		let release!: () => void, entered!: () => void
		const holding = new Promise<void>((resolve) => {
				release = resolve
			}),
			started = new Promise<void>((resolve) => {
				entered = resolve
			})
		const fixture = await testStorage('memory'),
			pending = vi.spyOn(fixture.store, 'pending')
		const kit = createKit({
			scope: null,
			adapter: fixture.store,
			client,
			beforeScope: (scope) => {
				if (scope === 'a') {
					entered()
					return holding
				}
			},
		})
		const rows = kit.collection({ id: 'rows', query })
		await rows.preload()
		const opening = kit.setScope('a')
		void opening.catch(() => {})
		try {
			await started
			await settles(next === 'close' ? kit.close() : kit.setScope(next))
			await settles(opening)
			expect(pending.mock.calls.some(([scope]) => scope === 'a')).toBe(false)
			if (next === 'b') await settles(kit.setScope('b'))
			release()
			await tick()
			await tick()
			expect(pending.mock.calls.some(([scope]) => scope === 'a')).toBe(false)
			if (next === 'b') {
				await rows.utils.awaitSync()
				expect(rows.toArray.map((row) => row._id)).toEqual(['server'])
			} else expect(rows.toArray).toEqual([])
		} finally {
			release()
			void kit.close().catch(() => {})
			await fixture.cleanup()
		}
	})

test('outside same-scope requests join the pending preparation promise', async () => {
	let release!: () => void
	let entered!: () => void
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	const holding = new Promise<void>((resolve) => {
		release = resolve
	})
	const kit = createKit({
		scope: null,
		client,
		beforeScope: () => {
			entered()
			return holding
		},
	})
	const opening = kit.setScope('a')
	try {
		await started
		const joining = kit.setScope('a')
		void joining.catch(() => {})
		expect(joining).toBe(opening)
		release()
		await settles(joining)
	} finally {
		release()
		await opening.catch(() => {})
		await kit.close().catch(() => {})
	}
})
