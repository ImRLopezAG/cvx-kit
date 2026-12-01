import { createCollection, createLiveQueryCollection, type SyncConfig } from '@tanstack/db'
import { expect, test } from 'vite-plus/test'

test('TanStack DB contract: config.sync swap and reload preserve dependent live queries', async () => {
	const source = (id: string): SyncConfig<{ id: string }, string> => ({
		sync({ begin, write, commit, markReady }) {
			begin({ snapshot: true })
			write({ type: 'insert', value: { id } })
			commit()
			markReady()
		},
	})
	const rows = createCollection({ getKey: (row: { id: string }) => row.id, sync: source('a') })
	const derived = createLiveQueryCollection((q) => q.from({ row: rows }))
	const frames: string[][] = []
	const sub = derived.subscribeChanges(() => frames.push(derived.toArray.map((r) => r.id)))
	try {
		await derived.preload()
		expect(derived.toArray.map((r) => r.id)).toEqual(['a'])
		rows.config.sync = source('b')
		await rows.reload()
		expect(derived.toArray.map((r) => r.id)).toEqual(['b'])
		expect(frames).toContainEqual(['b'])
	} finally {
		sub.unsubscribe()
		await derived.cleanup()
		await rows.cleanup()
	}
})
