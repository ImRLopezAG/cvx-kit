// bun scripts/bench-sync-write-path.ts --source /path/to/repo/src --out /tmp/write-path.json
// One open queue, serial writes, memory persistence, immediate fake native results.
// This measures local delivery bookkeeping, not a backend or browser round trip.
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import type { SyncPersistence } from '../src/sync/persistence'

const { values } = parseArgs({
	options: {
		source: { type: 'string', default: 'src' },
		samples: { type: 'string', default: '5000' },
		warmup: { type: 'string', default: '500' },
		label: { type: 'string', default: 'current' },
		out: { type: 'string' },
	},
})
const samples = Number(values.samples),
	warmup = Number(values.warmup)
if (!Number.isSafeInteger(samples) || samples < 1000 || !Number.isSafeInteger(warmup) || warmup < 0)
	throw new Error('Use at least 1000 samples and a nonnegative integer warmup')
const source = resolve(values.source!)
const { deliveryQueue }: typeof import('../src/sync/delivery') = await import(
	pathToFileURL(resolve(source, 'sync/delivery.ts')).href
)
const { memoryAdapter }: typeof import('../src/sync/collection') = await import(
	pathToFileURL(resolve(source, 'sync/collection.ts')).href
)
function summary(values: number[]) {
	const ordered = [...values].sort((a, b) => a - b)
	return {
		p50: ordered[Math.ceil(ordered.length * 0.5) - 1],
		p99: ordered[Math.ceil(ordered.length * 0.99) - 1],
	}
}
const modes = []
for (const serverLedger of [false, true]) {
	const raw: SyncPersistence = memoryAdapter()
	let admitted = 0,
		sent = 0,
		acknowledged = 0,
		calls = 0,
		transactions = 0
	let nextId = 0,
		applied = 0
	const storage: SyncPersistence = {
		...raw,
		async outbox(scope, change, select) {
			transactions++
			let admission = false,
				acknowledgement = false
			const result = await raw.outbox!(
				scope,
				(state) => {
					const before = state.entries.length
					const answer = change(state)
					admission = state.entries.length > before
					acknowledgement = state.entries.length < before
					return answer
				},
				select,
			)
			if (admission) admitted = performance.now()
			if (acknowledgement) acknowledged = performance.now()
			return result
		},
	}
	const q = deliveryQueue({
		storage,
		callerOwner: {},
		scope: 'steady-viewer',
		serverLedger,
		online: () => true,
		ledger: <T>(action: () => Promise<T>) => action(),
		execute: async (_ref, args) => {
			sent = performance.now()
			calls++
			const engine = args._sync
			if (
				args.id !== applied + 1 ||
				(serverLedger &&
					// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Verify the queue-generated envelope at the fake transport boundary.
					(!engine || typeof engine !== 'object' || !('seq' in engine) || engine.seq !== args.id))
			)
				throw new Error('Unexpected duplicate, order, or ledger sequence')
			applied++
			return `result:${args.id}`
		},
	})
	q.register('write', {
		targets: new Set(['rows']),
		activate: (_args, _id, answer) => answer(),
		landed: async () => false,
		confirmed() {},
	})
	await q.flush()
	const timings: Record<
		'enqueueToAdmitMs' | 'admitToSendMs' | 'sendToAckMs' | 'enqueueToAckMs' | 'callerMs',
		number[]
	> = {
		enqueueToAdmitMs: [],
		admitToSendMs: [],
		sendToAckMs: [],
		enqueueToAckMs: [],
		callerMs: [],
	}
	let measuredTransactions = 0
	try {
		for (let i = 0; i < warmup + samples; i++) {
			const start = performance.now(),
				beforeTransactions = transactions,
				id = ++nextId
			admitted = sent = acknowledged = 0
			const result = await q.enqueue('write', 'bench:write', { id })
			const caller = performance.now()
			await q.flush()
			if (
				result !== `result:${id}` ||
				!(start <= admitted && admitted <= sent && sent <= acknowledged)
			)
				throw new Error('Missing or out-of-order write-path timestamps')
			if (i >= warmup) {
				timings.enqueueToAdmitMs.push(admitted - start)
				timings.admitToSendMs.push(sent - admitted)
				timings.sendToAckMs.push(acknowledged - sent)
				timings.enqueueToAckMs.push(acknowledged - start)
				timings.callerMs.push(caller - start)
				measuredTransactions += transactions - beforeTransactions
			}
		}
		if (calls !== samples + warmup || applied !== calls) throw new Error('Handoff count mismatch')
		if ((await raw.outbox!('steady-viewer', (state) => state.entries)).length)
			throw new Error('Unacknowledged writes remain')
	} finally {
		await q.close()
	}
	modes.push({
		serverLedger,
		samples,
		warmup,
		calls,
		measuredTransactions,
		transactionsPerWrite: measuredTransactions / samples,
		milliseconds: Object.fromEntries(
			Object.entries(timings).map(([name, values]) => [name, summary(values)]),
		),
		timings,
	})
}
const result = {
	label: values.label,
	source,
	sourceHashes: Object.fromEntries(
		['sync/delivery.ts', 'sync/collection.ts'].map((file) => [
			file,
			createHash('sha256')
				.update(readFileSync(resolve(source, file)))
				.digest('hex'),
		]),
	),
	runtime: process.version,
	scenario:
		'one session; serial writes; memory persistence; immediate fake native success; no scope switches; no network',
	modes,
}
if (values.out) writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n')
console.log(
	JSON.stringify(
		{ ...result, modes: modes.map(({ timings: _timings, ...mode }) => mode) },
		null,
		2,
	),
)
