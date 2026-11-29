// Run through bench-sync-writes.mjs after tests. The transport executes real convex-test handlers.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { convexTest } from 'convex-test'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { convexToJson, jsonToConvex } from 'convex/values'
import { IDBFactory } from 'fake-indexeddb'
import { api, schema } from '../test/fixture-sync/functions'
import * as queries from '../test/fixture-sync/functions'
import * as writes from '../test/fixture-sync/writes'
import { sqliteShim } from '../test/fixture-sync/sqlite-shim'
import { tableMutationMetadata } from '../src/querying'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { createSync, createMemoryPersistence } from '../src/sync'
import { createNodeSQLitePersistence } from '../src/sync/node'
import { createBrowserPersistence } from '../src/sync/browser'
import { createExpoSQLitePersistence } from '../src/sync/expo'
const require = createRequire(import.meta.url)
// Convex exports this factory from its client module for testing; this is the actual hook's wrapper.
const { createMutation } = require(join(dirname(require.resolve('convex/react')), 'client.js'))
const encodeTs = (value) => {
	const b = Buffer.alloc(8)
	b.writeBigUInt64LE(BigInt(value))
	return b.toString('base64')
}

async function subject(kind, path) {
	const t = convexTest(schema, {
		'./_generated/api.ts': async () => ({ api }),
		'./projects.ts': async () => queries,
		'./writes.ts': async () => writes,
	})
	const id = await t.run((ctx) =>
		ctx.db.insert('projects', { name: 'before', budget: 1, status: 'active' }),
	)
	const server = t.withIdentity({ subject: 'Alice' })
	let chain = Promise.resolve(),
		closed = false
	class Socket {
		onopen
		onmessage
		onclose
		onerror
		queries = new Map()
		version = { querySet: 0, identity: 0, ts: encodeTs(0) }
		clock = 0
		constructor() {
			queueMicrotask(() => this.onopen?.({}))
		}
		receive(message) {
			if (!closed) this.onmessage?.({ data: JSON.stringify(message) })
		}
		async transition(querySet = this.version.querySet) {
			const modifications = []
			for (const [queryId, query] of this.queries)
				modifications.push({
					type: 'QueryUpdated',
					queryId,
					value: convexToJson(
						await server.query(makeFunctionReference(query.udfPath), jsonToConvex(query.args[0])),
					),
					logLines: [],
					journal: null,
				})
			const endVersion = { querySet, identity: 0, ts: encodeTs(++this.clock) }
			this.receive({ type: 'Transition', startVersion: this.version, endVersion, modifications })
			this.version = endVersion
		}
		send(encoded) {
			const message = JSON.parse(encoded)
			chain = chain
				.then(async () => {
					if (closed) return
					if (message.type === 'ModifyQuerySet') {
						for (const query of message.modifications)
							if (query.type === 'Add') this.queries.set(query.queryId, query)
							else this.queries.delete(query.queryId)
						await this.transition(message.newVersion)
					} else if (message.type === 'Mutation') {
						const result = await server.mutation(
							makeFunctionReference(message.udfPath),
							jsonToConvex(message.args[0]),
						)
						this.receive({
							type: 'MutationResponse',
							requestId: message.requestId,
							success: true,
							result: convexToJson(result),
							ts: encodeTs(this.clock + 1),
							logLines: [],
						})
						await this.transition()
					}
				})
				.catch((error) => {
					this.onerror?.(error)
					throw error
				})
		}
		close() {
			closed = true
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: 'done' }))
		}
	}
	const client = new ConvexReactClient('https://benchmark.convex.cloud', {
		webSocketConstructor: Socket,
		unsavedChangesWarning: false,
		logger: false,
	})
	const watch = client.watchQuery(api.projects.list, { status: 'active' })
	let notify = () => {}
	const unwatch = watch.onUpdate(() => notify())
	while (!watch.localQueryResult()) await new Promise((r) => setImmediate(r))
	let disk, db, sync, rows, hold
	if (kind.startsWith('sync-')) {
		const platform = kind.replace('sync-auto-', '').replace('sync-', '')
		if (platform === 'memory') disk = createMemoryPersistence()
		if (platform === 'node') disk = createNodeSQLitePersistence(join(path, 'cache.sqlite'))
		if (platform === 'indexeddb-shim')
			disk = await createBrowserPersistence({
				indexedDB: new IDBFactory(),
				name: crypto.randomUUID(),
			})
		if (platform === 'expo-shim') {
			db = sqliteShim(join(path, 'expo.sqlite'))
			disk = await createExpoSQLitePersistence(db)
		}
		sync = createSync({
			client,
			scope: kind,
			persistence: disk,
			manifest: kind.startsWith('sync-auto-')
				? unsafeTrustGeneratedSyncManifest({
						'writes:renameOwned': (await tableMutationMetadata(writes.renameOwned))!,
					})
				: undefined,
		})
		rows = sync.list(api.projects.list, { status: 'active' })
		hold = rows.utils.retain()
		await rows.utils.awaitSync()
	}
	const read = () => (rows ? rows.toArray[0]?.name : watch.localQueryResult()?.[0]?.name)
	const stop = rows ? rows.subscribeChanges(() => notify()) : undefined
	const mutation = createMutation(writes.writeApi.writes.rename, client)
	const optimistic = mutation.withOptimisticUpdate((store, args) => {
		const list = store.getQuery(api.projects.list, { status: 'active' })
		if (list)
			store.setQuery(
				api.projects.list,
				{ status: 'active' },
				list.map((row) => (row._id === args.id ? { ...row, name: args.name } : row)),
			)
	})
	return {
		kind,
		async sample(index) {
			const name = kind.startsWith('sync-auto-') ? `value-${index}` : ` value-${index} `
			let painted
			const start = performance.now()
			notify = () => {
				if (painted === undefined && (read() === name || read() === name.trim()))
					painted = performance.now() - start
			}
			const args = { id, name }
			const pending = kind.startsWith('sync-auto-')
				? sync.mutation(makeFunctionReference('writes:renameOwned'), args)
				: sync
					? sync.mutation(writes.writeApi.writes.rename, args, {
							optimistic: (edit) => edit.patch(rows, id, { name }),
						})
					: kind === 'convex-optimistic'
						? optimistic(args)
						: mutation(args)
			if (kind !== 'plain-awaited' && read() !== name)
				throw Error('No synchronous optimistic publication')
			await pending
			const confirmed = performance.now() - start
			if (read() !== name.trim() || painted === undefined)
				throw Error('No confirmed observer frame')
			notify = () => {}
			return { paint: painted, confirmed }
		},
		async close() {
			stop?.unsubscribe()
			hold?.()
			await sync?.close()
			unwatch()
			await client.close()
			await chain
			await disk?.close?.()
			await db?.closeAsync()
		},
	}
}
const directory = mkdtempSync(join(tmpdir(), 'sync-write-bench-'))
const subjects = []
try {
	for (const kind of [
		'plain-awaited',
		'convex-optimistic',
		'sync-auto-memory',
		'sync-auto-node',
		'sync-auto-indexeddb-shim',
		'sync-auto-expo-shim',
		'sync-memory',
		'sync-node',
		'sync-indexeddb-shim',
		'sync-expo-shim',
	])
		subjects.push(await subject(kind, directory))
	if (process.argv.includes('--smoke')) {
		for (const s of subjects) await s.sample(-1)
		console.log('All subjects deliver optimistic and confirmed rows')
	} else {
		const state = {
			uptime: execFileSync('uptime', { encoding: 'utf8' }).trim(),
			power: execFileSync('sh', ['-c', 'pmset -g | grep lowpowermode'], {
				encoding: 'utf8',
			}).trim(),
		}
		const values = Object.fromEntries(subjects.map((s) => [s.kind, { paint: [], confirmed: [] }]))
		for (let iteration = 0; iteration < 1050; iteration++)
			for (let offset = 0; offset < subjects.length; offset++) {
				const s = subjects[(iteration + offset) % subjects.length],
					result = await s.sample(iteration)
				if (iteration >= 50) {
					values[s.kind].paint.push(result.paint)
					values[s.kind].confirmed.push(result.confirmed)
				}
			}
		const percentile = (samples, p) =>
			samples.sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]
		const summary = Object.fromEntries(
			Object.entries(values).map(([kind, metrics]) => [
				kind,
				Object.fromEntries(
					Object.entries(metrics).map(([metric, samples]) => [
						metric,
						{
							samples: samples.length,
							p50: percentile(samples, 0.5),
							p99: percentile(samples, 0.99),
						},
					]),
				),
			]),
		)
		const comparisons = Object.fromEntries(
			['memory', 'node', 'indexeddb-shim', 'expo-shim'].flatMap((platform) =>
				['sync-' + platform, 'convex-optimistic'].flatMap((baseline) =>
					['paint', 'confirmed'].map((metric) => {
						const a = summary['sync-auto-' + platform][metric],
							b = summary[baseline][metric]
						return [
							`auto-${platform}-vs-${baseline}/${metric}`,
							{
								p50Ratio: a.p50 / b.p50,
								p99Ratio: a.p99 / b.p99,
								p50Difference: a.p50 - b.p50,
								p99Difference: a.p99 - b.p99,
							},
						]
					}),
				),
			),
		)
		const report = {
			state,
			unit: 'ms',
			definition:
				'call to local observer delivery (paint proxy), and mutation promise resolution; controlled in-process protocol, real Convex client and convex-test handlers; no network RTT or React rendering',
			summary,
			comparisons,
		}
		writeFileSync(process.argv[2] ?? '/tmp/sync/phase7-client-timings.json', JSON.stringify(report, null, 2))
		console.log(JSON.stringify(report, null, 2))
	}
} finally {
	for (const s of subjects) await s.close()
	rmSync(directory, { recursive: true, force: true })
}
