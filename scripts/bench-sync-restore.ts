import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, memoryAdapter } from '../src/sync'
import { restoreTransport, type RestoreRow } from '../test/fixture-sync/restore'
const query = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	{ page: RestoreRow[]; continueCursor: string; isDone: boolean }
>('restore:bench')
const phase = process.argv[2] ?? 'after'
const rounds = Number(process.argv[3] ?? 30)
const samples = new Map<number, number[]>([
	[5, []],
	[12, []],
])
for (let round = 0; round < rounds; round++) {
	for (const count of round % 2 ? [12, 5] : [5, 12]) {
		const adapter = memoryAdapter()
		const options = { id: 'bench', scope: 'viewer', query, pageSize: 2, adapter }
		const seed = kitCollection({ ...options, client: restoreTransport(count * 2 + 2).client })
		await seed.preload()
		await seed.utils.awaitSync()
		for (let i = 1; i < count; i++) await seed.loadMore()
		await seed.utils.close()
		const start = performance.now()
		const warm = kitCollection({ ...options, client: restoreTransport(count * 2 + 2, 80).client })
		await warm.preload()
		await warm.utils.awaitSync()
		// awaitSync's barrier follows the entire restored range, not its first page.
		if (warm.toArray.length !== count * 2) throw new Error('Restored range lost rows')
		samples.get(count)!.push(performance.now() - start)
		await warm.utils.close()
	}
}
const table = [...samples].map(([pages, values]) => {
	const ordered = [...values].sort((a, b) => a - b)
	return {
		pages: Number(pages),
		rounds: values.length,
		p50: ordered[Math.ceil(ordered.length * 0.5) - 1],
		p99: ordered[Math.ceil(ordered.length * 0.99) - 1],
	}
})
const output = { phase, roundTripMs: 80, samples: Object.fromEntries(samples), table }
const outputPath = process.argv[4] ?? join(mkdtempSync(join(tmpdir(), 'sync-restore-results-')), `restore-bench-${phase}.json`)
mkdirSync(dirname(outputPath), { recursive: true })
writeFileSync(outputPath, JSON.stringify(output, null, 2))
console.log('Evidence:', outputPath)
console.log(JSON.stringify(table))
