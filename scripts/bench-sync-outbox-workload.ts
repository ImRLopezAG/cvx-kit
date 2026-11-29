// Interleaved real handler/device-store workload. Run timing only after heavy checks.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { convexTest } from 'convex-test'
import { makeFunctionReference } from 'convex/server'
import { createSync } from '../src/sync'
import { tableMutationMetadata } from '../src/querying'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { encodeWriteValue } from '../src/sync/write-queue'
import { schema, api } from '../test/fixture-sync/functions'
import * as queries from '../test/fixture-sync/functions'
import * as writes from '../test/fixture-sync/writes'
import { testStorage, storageKinds } from '../test/fixture-sync/stores'
const metadata = (await tableMutationMetadata(writes.renameOwned))!
const manifest = unsafeTrustGeneratedSyncManifest({ 'writes:renameOwned': metadata })
const ref = makeFunctionReference('writes:renameOwned')
const percentile = (a, p) => [...a].sort((a, b) => a - b)[Math.ceil(a.length * p) - 1]
const results = {}
for (const phase of process.argv.includes('--replay-only')
	? ['replay']
	: ['append', 'startup', 'replay']) {
	const state = {
		uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
		power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], { encoding: 'utf8' }).trim(),
	}
	console.log('Timing state', phase, state)
	const subjects = []
	for (const kind of storageKinds)
		for (const count of phase === 'append'
			? [1]
			: phase === 'replay'
				? [1, 10, 100, 1000]
				: [1, 10, 100]) {
			const storage = await testStorage(kind)
			const samples = []
			subjects.push({ kind, count, storage, samples })
		}
	try {
		for (let i = 0; i < 1020; i++)
			for (let offset = 0; offset < subjects.length; offset++) {
				const s = subjects[(offset + i) % subjects.length]
				if (i >= 220 && s.samples.length >= 200 && percentile(s.samples, 0.5) >= 5) continue
				const t = convexTest(schema, {
					'./projects.ts': async () => queries,
					'./writes.ts': async () => writes,
					'./_generated/server.ts': async () => ({}),
				})
				const id = await t.run((ctx) =>
					ctx.db.insert('projects', { name: 'base', budget: 1, status: 'active' }),
				)
				const reader = t.withIdentity({ subject: 'Alice' })
				let online = false
				const listeners = new Set<() => void>()
				const client = {
					query: (ref, args) => reader.query(ref, args),
					mutation: (ref, args) => reader.mutation(ref, args),
					onUpdate(ref, args, receive) {
						void reader.query(ref, args).then(receive)
						return () => {}
					},
					connectionState: () => ({ isWebSocketConnected: online }),
					subscribeToConnectionState(fn) {
						listeners.add(fn)
						return () => listeners.delete(fn)
					},
				}
				const store = s.storage.store
				await store.outbox!('bench', (next) => {
					next.entries = []
					next.failed = []
					next.held = false
				})
				const base = createSync({ client, scope: 'bench', persistence: store, manifest })
				const source = base.list(api.projects.list, { status: 'active' }),
					release = source.utils.retain()
				await source.utils.awaitSync()
				release()
				await base.close()
				const issuedAt = Date.now()
				if (phase !== 'append')
					await store.outbox!('bench', (next) => {
						next.entries = Array.from({ length: s.count }, (_, j) => ({
							id: `${issuedAt}:${crypto.randomUUID()}`,
							name: 'writes:renameOwned',
							args: encodeWriteValue({ id, name: `pending-${j}` }),
							fingerprint: metadata.fingerprint,
							createdAt: issuedAt,
						}))
					})
				const start = performance.now()
				const sync = createSync({ client, scope: 'bench', persistence: store, manifest })
				const rows = sync.list(api.projects.list, { status: 'active' }),
					hold = rows.utils.retain()
				if (phase === 'append') {
					await rows.utils.awaitSync()
					const begin = performance.now()
					void sync.mutation(ref, { id, name: 'queued' }).catch(() => {})
					await sync.flushWrites()
					if (i >= 20) s.samples.push(performance.now() - begin)
				} else {
					await rows.preload()
					await sync.flushWrites()
					if (rows.toArray[0]?.name !== `pending-${s.count - 1}`)
						throw Error('Missing rebuilt automatic effects')
					if (phase === 'startup') {
						if (i >= 20) s.samples.push(performance.now() - start)
					} else {
						const begin = performance.now()
						online = true
						listeners.forEach((fn) => fn())
						await sync.flushWrites()
						const elapsed = performance.now() - begin
						if (
							sync.getWriteState().pendingCount !== 0 ||
							(await t.run((ctx) => ctx.db.query('syncReceipts').collect())).length !== s.count
						)
							throw Error('Incomplete replay')
						if (i >= 20) s.samples.push(elapsed)
					}
				}
				hold()
				await sync.close()
			}
		const summary = Object.fromEntries(
			subjects.map((s) => [
				`${s.kind}/${s.count}`,
				{ n: s.samples.length, p50: percentile(s.samples, 0.5), p99: percentile(s.samples, 0.99) },
			]),
		)
		const comparisons = Object.fromEntries(
			subjects
				.filter((s) => s.kind !== 'memory')
				.map((s) => {
					const a = summary[`${s.kind}/${s.count}`],
						b = summary[`memory/${s.count}`]
					return [
						`${s.kind}/${s.count}-vs-memory`,
						{
							p50Ratio: a.p50 / b.p50,
							p99Ratio: a.p99 / b.p99,
							p50Difference: a.p50 - b.p50,
							p99Difference: a.p99 - b.p99,
						},
					]
				}),
		)
		results[phase] = { state, summary, comparisons }
		console.log(JSON.stringify({ phase, state, summary, comparisons }))
		writeFileSync(
			process.argv[2] ?? '/tmp/sync/phase7-outbox-bench.json',
			JSON.stringify(results, null, 2),
		)
	} finally {
		for (const s of subjects) await s.storage.cleanup()
	}
}
