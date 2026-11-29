/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Benchmark operator cases are enumerated runtime inputs to the real shared contract. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { convexTest } from 'convex-test'
import { v } from 'convex/values'
import { createSync } from '../../../src/sync'
import { createNodeSQLitePersistence } from '../../../src/sync/node'
import { unsafeTrustGeneratedSyncManifest, defineFilterContract } from '../../../src/filters'
import { browseQueryMetadata } from '../../../src/querying'
import * as functions from '../../../test/fixture-sync/functions'
import { transport } from '../../../test/fixture-sync/transport'
const { schema, api, browse } = functions
const output = process.argv[2] ?? '/tmp/sync/bench'

const manifest = unsafeTrustGeneratedSyncManifest({
	'projects:browseList': (await browseQueryMetadata(browse))!,
})
const directory = mkdtempSync('/tmp/sync-client-bench-')
const persistence = createNodeSQLitePersistence(join(directory, 'snapshots.sqlite'))
const rowsizes = [25, 250, 2500],
	results = []
const percentile = (samples: number[], p: number) =>
	[...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]!
try {
	for (const size of rowsizes) {
		const state = {
			uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
			power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], {
				encoding: 'utf8',
			}).trim(),
		}
		console.log('Client timing state', size, state)
		const db = convexTest(schema, {
			'./projects.ts': async () => functions,
			'./_generated/server.ts': async () => ({}),
		})
		await db.run(async (ctx) => {
			for (let budget = 0; budget < size; budget++)
				await ctx.db.insert('projects', { budget, name: `item${budget}`, status: 'active' })
		})
		const reader = db.withIdentity({ subject: 'bench' })
		const net = transport(reader),
			offline = transport(reader, true)
		const warmScope = `warm-${size}`
		const settings = {}
		const readargs = { tenant: 't', filters: {} }
		const seed = createSync({ client: net.client, scope: warmScope, persistence, manifest })
		const first = seed.list(api.projects.browseList, readargs, settings)
		await first.utils.awaitSync()
		assert.equal(first.size, size)
		const docs = first.toArray
		await seed.close()
		const [entry] = await persistence.entries(warmScope)
		assert.ok(entry)
		const snapshot = await persistence.read(warmScope, entry.key)
		assert.ok(snapshot)
		let counter = 0
		const contract = defineFilterContract({
			budget: v.optional(v.number()),
			name: v.string(),
			status: v.string(),
		})
		const ops = {
			eq: { budget: 1 },
			in: { budget: { in: [1, 2, 3] } },
			gt: { budget: { gt: size / 2 } },
			gte: { budget: { gte: size / 2 } },
			lt: { budget: { lt: size / 2 } },
			lte: { budget: { lte: size / 2 } },
			exists: { budget: { exists: true } },
			and: { and: [{ budget: { gte: 0 } }, { status: 'active' }] },
			or: { or: [{ budget: 0 }, { status: 'active' }] },
			not: { not: { status: 'archived' } },
		}
		const subjects: Record<string, () => Promise<number>> = {}
		for (const kind of [
			'warm-historical',
			'warm-live',
			'cold-live',
			'derived-preview',
			'exact-fetch',
		])
			subjects[kind] = async () => {
				const cold = kind === 'cold-live' || kind === 'exact-fetch'
				const scope = cold ? `cold-${counter++}` : warmScope
				const paused = kind === 'warm-historical' || kind === 'derived-preview'
				const args =
					kind === 'derived-preview' || kind === 'exact-fetch'
						? { tenant: 't', filters: { status: 'active' as const } }
						: readargs
				const start = performance.now()
				const sync = createSync({
					client: paused ? offline.client : net.client,
					scope,
					persistence,
					manifest,
				})
				const page = sync.list(api.projects.browseList, args, settings)
				if (paused) await page.preload()
				else await page.utils.awaitSync()
				const elapsed = performance.now() - start
				if (kind === 'derived-preview') assert.equal(page.utils.getPreview()?.coverage, 'complete')
				if (kind === 'warm-historical') assert.equal(page.utils.getState().status, 'historical')
				await sync.close()
				if (cold) await persistence.purge(scope)
				return elapsed
			}
		subjects['snapshot-write'] = async () => {
			const start = performance.now()
			await persistence.write('writes', 'page', snapshot)
			return performance.now() - start
		}
		for (const [operator, filter] of Object.entries(ops))
			subjects[`evaluate-${operator}-per-row`] = async () => {
				const start = performance.now()
				for (const doc of docs) contract.evaluate(filter, doc)
				return (performance.now() - start) / size
			}
		const names = Object.keys(subjects),
			samples: Record<string, number[]> = {},
			counts: Record<string, number> = {}
		for (const name of names) {
			const pilot = []
			for (let i = 0; i < 10; i++) pilot.push(await subjects[name]!())
			counts[name] = percentile(pilot, 0.5) < 5 ? 1000 : 200
			samples[name] = []
		}
		for (let i = 0; i < 1000; i++) {
			for (let j = 0; j < names.length; j++) {
				const name = names[(i + j) % names.length]!
				if (i < counts[name]!) samples[name]!.push(await subjects[name]!())
			}
			if (i === 199)
				for (const name of names)
					if (counts[name] === 200 && percentile(samples[name]!, 0.5) < 5) counts[name] = 1000
		}
		const summary = Object.fromEntries(
			names.map((name) => [
				name,
				{
					n: samples[name]!.length,
					p50: percentile(samples[name]!, 0.5),
					p99: percentile(samples[name]!, 0.99),
				},
			]),
		)
		results.push({ size, summary, samples })
		writeFileSync(
			join(output, `client-${size}.json`),
			JSON.stringify(
				{
					state,
					method:
						'Node file-backed SQLite; convex-test real kit query delivery; interleaved subjects; nearest-rank ms, evaluator ms per row',
					...results.at(-1),
				},
				null,
				2,
			),
		)
		console.log('Client result', size, summary)
		await persistence.purge(warmScope)
	}
} finally {
	await persistence.close()
	rmSync(directory, { recursive: true, force: true })
}
