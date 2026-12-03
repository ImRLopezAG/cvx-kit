// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { cursorPages, type SavedPages } from '../src/sync/pages'

type Row = { _id: string }
function saved(count: number): SavedPages<Row> {
	return {
		version: 2,
		pages: Array.from({ length: count }, (_, i) => ({
			cursor: i === 0 ? null : String(i - 1),
			endCursor: String(i),
			rows: [{ _id: `saved:${i}` }],
			continueCursor: String(i),
			isDone: i === count - 1,
		})),
	}
}
function controlled(count: number) {
	const watches: {
		cursor: string | null
		endCursor?: string
		active: boolean
		answered: boolean
		yes: (value: {
			page: Row[]
			continueCursor: string | undefined
			isDone: boolean
			pageStatus?: string | null
			splitCursor?: string
		}) => void
		no: (error: Error) => void
	}[] = []
	const publications: Row[][] = []
	const c = cursorPages<Row>({
		size: 1,
		key: (row) => row._id,
		maxBytes: 1000000,
		publish: (rows) => publications.push(rows),
		fail: () => c.stop(),
		subscribe(args, yes, no) {
			// SAFETY: cursorPages constructs these options for this subscription boundary.
			const opts = args.paginationOpts as { cursor: string | null; endCursor?: string }
			const watch = { ...opts, active: true, answered: false, yes, no }
			watches.push(watch)
			return () => {
				watch.active = false
			}
		},
	})
	function answer(watch: (typeof watches)[number], splitCursor?: string) {
		watch.answered = true
		watch.yes({
			page: [{ _id: `fresh:${watch.endCursor}` }],
			continueCursor: watch.endCursor,
			isDone: watch.endCursor === String(count - 1),
			pageStatus: splitCursor ? 'SplitRecommended' : null,
			splitCursor,
		})
	}
	return { c, watches, publications, answer }
}

test('2000 restored intervals admit in order and stop fences queued and late answers', () => {
	const { c, watches, publications, answer } = controlled(2000)
	expect(c.restore(saved(2000))).toHaveLength(2000)
	expect(watches).toHaveLength(16)
	for (let i = 0; i < 16; i++) {
		expect(watches[i]!.cursor).toBe(i === 0 ? null : String(i - 1))
		answer(watches[i]!)
		expect(watches).toHaveLength(17 + i)
		expect(watches.filter((w) => w.active && !w.answered)).toHaveLength(16)
	}
	expect(publications).toEqual([])
	c.stop()
	for (const watch of watches) answer(watch)
	expect(watches).toHaveLength(32)
	expect(watches.filter((w) => w.active)).toEqual([])
	expect(publications).toEqual([])
})

test('restored split replacements share admission slots and all nested intervals must be fresh', () => {
	const { c, watches, publications, answer } = controlled(20)
	c.restore(saved(20))
	try {
		answer(watches[0]!, '-0.5')
		expect(watches).toHaveLength(17)
		expect(watches.filter((w) => w.active && !w.answered)).toHaveLength(16)
		// Original intervals are admitted before their replacement children.
		for (let i = 1; i < 20; i++) {
			expect(watches[i]!.cursor).toBe(String(i - 1))
			answer(watches[i]!)
			expect(watches.filter((w) => w.active && !w.answered).length).toBeLessThanOrEqual(16)
		}
		expect(publications).toEqual([])
		answer(watches[20]!, '-0.75')
		answer(watches[21]!)
		expect(publications).toEqual([])
		answer(watches[22]!)
		expect(publications).toEqual([])
		answer(watches[23]!)
		expect(publications).toHaveLength(1)
		expect(publications[0]).toHaveLength(22)
	} finally {
		c.stop()
	}
	expect(watches.filter((w) => w.active)).toEqual([])
})

test('2000 synchronous fresh restore answers drain without recursive subscription growth', async () => {
	let active = 0,
		depth = 0,
		maxDepth = 0,
		publications = 0
	const c = cursorPages<Row>({
		size: 1,
		key: (row) => row._id,
		maxBytes: 1000000,
		publish: () => {
			publications++
		},
		fail: (error) => {
			throw error
		},
		subscribe(args, yes) {
			depth++
			maxDepth = Math.max(maxDepth, depth)
			active++
			// SAFETY: cursorPages constructs these options from the saved intervals below.
			const opts = args.paginationOpts as { endCursor: string }
			yes({ page: [], continueCursor: opts.endCursor, isDone: opts.endCursor === '1999' })
			depth--
			return () => {
				active--
			}
		},
	})
	c.restore(saved(2000))
	expect(publications).toBe(0)
	await Promise.resolve()
	expect(publications).toBe(1)
	expect(maxDepth).toBe(1)
	expect(active).toBe(2000)
	c.stop()
	expect(active).toBe(0)
})

for (const cause of ['InvalidCursor', 'Unauthorized'])
	test(`${cause} abandons queued restore intervals and releases active watchers`, () => {
		const { c, watches, publications, answer } = controlled(2000)
		c.restore(saved(2000))
		const stale = [...watches]
		watches[0]!.no(new Error(cause))
		expect(watches.filter((w) => w.active)).toHaveLength(cause === 'InvalidCursor' ? 1 : 0)
		expect(watches).toHaveLength(cause === 'InvalidCursor' ? 17 : 16)
		for (const watch of stale) answer(watch)
		expect(publications).toEqual([])
		c.stop()
		expect(watches.filter((w) => w.active)).toEqual([])
	})

test('refresh joins bounded restoration and settles after the entire range', async () => {
	const { c, watches, publications, answer } = controlled(2000)
	c.restore(saved(2000))
	let fetches = 0,
		settled = false
	const refresh = c
		.refresh(async () => {
			fetches++
			return null
		})
		.then(() => {
			settled = true
		})
	try {
		await Promise.resolve()
		expect(fetches).toBe(0)
		expect(settled).toBe(false)
		for (let i = 0; i < 2000; i++) {
			answer(watches[i]!)
			expect(watches.filter((w) => w.active && !w.answered).length).toBeLessThanOrEqual(16)
		}
		await refresh
		expect(publications.at(-1)).toHaveLength(2000)
		expect(settled).toBe(true)
	} finally {
		c.stop()
		await refresh.catch(() => {})
	}
})

test('stop rejects refresh joined to restoration without starting more work', async () => {
	const { c, watches } = controlled(20)
	c.restore(saved(20))
	let fetches = 0
	const refresh = c.refresh(async () => {
		fetches++
		return null
	})
	const rejection = expect(refresh).rejects.toThrow('stopped')
	c.stop()
	await rejection
	expect(fetches).toBe(0)
	expect(watches).toHaveLength(16)
})
