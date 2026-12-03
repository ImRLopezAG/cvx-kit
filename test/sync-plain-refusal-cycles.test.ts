// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { retainedStore } from '../src/sync/retention'
import { storageKinds, testStorage } from './fixture-sync/stores'

for (const kind of storageKinds)
	test(`${kind}: independent refusing origins keep the durable fence until both succeed`, async () => {
		const storage = await testStorage(kind)
		try {
			const identity = 'refusal:["A","rows:list",{}]'
			const first = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			const second = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			await Promise.all([first.flush(), second.flush()])
			await first.markPlain(identity, 'first')
			await first.finishRefusal(identity)
			await second.markPlain(identity, 'second')
			await second.finishRefusal(identity)
			const generation = await storage.store.markerVersions('A')
			await second.markPlain(identity, 'second')
			expect(await storage.store.markerVersions('A')).toEqual(generation)
			expect(await first.grantAcknowledgement(identity)()).toBe(false)
			expect(await storage.store.pending('A')).toContain(identity)
			const reload = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			await reload.flush()
			expect(await reload.grantAcknowledgement(identity)()).toBe(false)
			expect(await storage.store.pending('A')).toContain(identity)
			expect(await second.grantAcknowledgement(identity)()).toBe(true)
			expect(await storage.store.pending('A')).toEqual([])
		} finally {
			await storage.cleanup()
		}
	})

for (const kind of storageKinds)
	test(`${kind}: an abandoned origin stays fenced through reload until scope purge`, async () => {
		const storage = await testStorage(kind)
		try {
			const identity = 'refusal:["A","rows:list",{}]'
			const origin = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			await origin.flush()
			await origin.markPlain(identity, 'closed-origin')
			await origin.finishRefusal(identity)
			const reload = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			await reload.flush()
			expect(await reload.grantAcknowledgement(identity)()).toBe(false)
			expect(await storage.store.pending('A')).toContain(identity)
			await reload.purge()
			expect(await storage.store.pending('A')).toEqual([])
		} finally {
			await storage.cleanup()
		}
	})

for (const kind of storageKinds)
	test(`${kind}: retrying a failed cycle marker persists both the refusal and origin receipt`, async () => {
		const storage = await testStorage(kind)
		try {
			let fail = true
			const adapter = {
				...storage.store,
				mark: (...args: Parameters<typeof storage.store.mark>) => {
					if (fail) {
						fail = false
						return Promise.reject(new Error('mark unavailable'))
					}
					return storage.store.mark(...args)
				},
			}
			const origin = retainedStore(adapter, 'A', {}, Date.now, () => {})
			await origin.flush()
			const identity = 'refusal:["A","rows:list",{}]'
			await expect(origin.markPlain(identity, 'first')).rejects.toThrow('mark unavailable')
			await origin.retry()
			const markers = await storage.store.pending('A')
			expect(markers).toContain(identity)
			expect(markers.filter((marker) => marker?.startsWith('plain-refusal:'))).toHaveLength(1)
			const peer = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			await peer.flush()
			expect(await peer.grantAcknowledgement(identity)()).toBe(false)
			expect(await storage.store.pending('A')).toContain(identity)
		} finally {
			await storage.cleanup()
		}
	})

for (const kind of storageKinds)
	test(`${kind}: a new refusal survives an older successful answer acknowledging its cycle`, async () => {
		const storage = await testStorage(kind)
		let release = () => {}
		try {
			const blocked = new Promise<void>((resolve) => {
				release = resolve
			})
			let entered = () => {}
			const started = new Promise<void>((resolve) => {
				entered = resolve
			})
			let hold = true
			const adapter = {
				...storage.store,
				async unmark(...args: Parameters<typeof storage.store.unmark>) {
					if (hold && args[1]?.startsWith('plain-refusal:')) {
						hold = false
						entered()
						await blocked
					}
					return storage.store.unmark(...args)
				},
			}
			const identity = 'refusal:["A","rows:list",{}]'
			const origin = retainedStore(adapter, 'A', {}, Date.now, () => {})
			await origin.flush()
			await origin.markPlain(identity, 'first')
			await origin.finishRefusal(identity)
			const oldAnswer = origin.grantAcknowledgement(identity)()
			await started
			await origin.markPlain(identity, 'first')
			await origin.finishRefusal(identity)
			release()
			expect(await oldAnswer).toBe(false)
			const reload = retainedStore(storage.store, 'A', {}, Date.now, () => {})
			await reload.flush()
			expect(await reload.grantAcknowledgement(identity)()).toBe(false)
			expect(await storage.store.pending('A')).toContain(identity)
			expect(await origin.grantAcknowledgement(identity)()).toBe(true)
			expect(await storage.store.pending('A')).toEqual([])
		} finally {
			release()
			await storage.cleanup()
		}
	})
