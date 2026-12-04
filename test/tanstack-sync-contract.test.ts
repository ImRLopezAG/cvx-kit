import { createCollection, createLiveQueryCollection, type SyncConfig } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'

test('TanStack DB contract: retirement and replacement preserve dependent live queries', async () => {
	let retire!: () => void
	const source = (id: string | null): SyncConfig<{ id: string }, string> => ({
		sync({ begin, write, commit, markReady, truncate }) {
			retire = () => {
				begin()
				truncate({ markReady: false })
				commit()
			}
			begin({ snapshot: true })
			if (id !== null) write({ type: 'insert', value: { id } })
			commit()
			markReady()
		},
	})
	const rows = createCollection({ getKey: (row: { id: string }) => row.id, sync: source('a') })
	const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
	const frames: string[][] = []
	const sub = derived.subscribeChanges(() => frames.push(derived.toArray.map((r) => r.id)), {
		includeInitialState: true,
	})
	try {
		await derived.preload()
		expect(rows.toArray.map((r) => r.id)).toEqual(['a'])
		expect(derived.toArray.map((r) => r.id)).toEqual(['a'])
		// Publish retirement before reload, just as kit clears the active source.
		retire()
		rows.config.sync = source(null)
		await rows.reload()
		expect(rows.toArray).toEqual([])
		expect(derived.toArray).toEqual([])
		await expect.poll(() => frames).toContainEqual([])
		const replacementFrames = frames.length
		rows.config.sync = source('b')
		await rows.reload()
		expect(rows.toArray.map((r) => r.id)).toEqual(['b'])
		expect(derived.toArray.map((r) => r.id)).toEqual(['b'])
		expect(frames).toContainEqual(['b'])
		expect(frames.slice(replacementFrames).flat()).not.toContain('a')
		rows.config.sync = source('c')
		await rows.reload()
		expect(rows.toArray.map((r) => r.id)).toEqual(['c'])
		expect(derived.toArray.map((r) => r.id)).toEqual(['c'])
		expect(frames).toContainEqual(['c'])
	} finally {
		sub.unsubscribe()
		await derived.cleanup()
		await rows.cleanup()
	}
})

test('TanStack DB contract: finish an unanswered provisional run under held publication before replacement', async () => {
	let finish!: () => void
	const rows = createCollection({
		getKey: (row: { id: string }) => row.id,
		sync: {
			sync({ begin, write, commit, markReady }) {
				finish = markReady
				begin({ snapshot: true })
				write({ type: 'insert', value: { id: 'saved' } })
				commit()
				// The initial server answer is still absent.
			},
		},
	})
	const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
	const frames: string[][] = []
	const sub = derived.subscribeChanges(() => frames.push(derived.toArray.map((r) => r.id)), {
		includeInitialState: true,
	})
	try {
		rows.startSyncImmediate()
		const publication = rows._deferPublication()
		finish()
		rows.config.sync = {
			sync({ begin, write, commit, markReady }) {
				begin({ snapshot: true })
				write({ type: 'insert', value: { id: 'live' } })
				commit()
				markReady()
			},
		}
		await rows.reload()
		// Readiness can publish the already visible preview; held replacement must not erase it.
		expect(frames.every((frame) => frame.join() === 'saved')).toBe(true)
		publication.publish()
		await derived.preload()
		expect(rows.toArray.map((r) => r.id)).toEqual(['live'])
		expect(derived.toArray.map((r) => r.id)).toEqual(['live'])
		expect(frames).toContainEqual(['live'])
		expect(frames).not.toContainEqual([])
	} finally {
		sub.unsubscribe()
		await derived.cleanup()
		await rows.cleanup()
	}
})
