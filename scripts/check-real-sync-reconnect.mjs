import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
const directory = resolve(process.argv[2])
const mode = process.argv[3] ?? 'green'
const summary = []
for (const sdk of ['simple', 'react']) {
	for (const ledger of [true, false]) {
		const file = join(directory, `${sdk}-${ledger ? 'ledger' : 'noledger'}.json`)
		const data = JSON.parse(readFileSync(file, 'utf8'))
		const counts = new Map()
		for (const row of data.snapshots.at(-1).server)
			counts.set(row.index, (counts.get(row.index) ?? 0) + 1)
		assert.equal(data.outcomes.length, 39)
		assert.equal(counts.size, 39)
		const sends = data.events.filter((e) => e.type === 'send-sdk' && e.message?.type)
		const connects = sends.filter((e) => e.message.type === 'Connect')
		const mutations = sends.filter((e) => e.message.type === 'Mutation')
		const late = mode !== 'control'
		assert.deepEqual(
			connects.map((e) => e.message.connectionCount),
			late ? [1, 2, 3] : [0, 1, 2, 3],
		)
		assert.equal(new Set(connects.map((e) => e.message.sessionId)).size, 1)
		const replays = []
		for (const index of [5, 18, 31]) {
			const pair = mutations.filter((e) => e.message.args[0].index === index)
			assert.equal(pair.length, 2, `index ${index} must be resent`)
			assert.equal(pair[0].message.requestId, pair[1].message.requestId)
			assert.deepEqual(pair[0].message.args, pair[1].message.args)
			assert.equal(!!pair[0].message.args[0]._sync, ledger)
			const replies = data.events.filter(
				(e) =>
					e.type === 'receive-sdk' &&
					e.message.type === 'MutationResponse' &&
					e.message.requestId === pair[0].message.requestId,
			)
			assert.equal(replies.length, 1)
			const failure = late && ledger && index === 5
			assert.equal(replies[0].message.success, !failure)
			if (failure) {
				assert.equal(replies[0].message.errorData._sync, 'already-applied')
				assert.equal(replies[0].message.errorData.seq, pair[0].message.args[0]._sync.seq)
				if (mode === 'green') assert.equal(replies[0].message.errorData.result, index)
			}
			replays.push({
				index,
				requestId: pair[0].message.requestId,
				originalConnection: pair[0].connection,
				replayConnection: pair[1].connection,
				reply: replies[0].message,
			})
		}
		for (let index = 0; index < 39; index++)
			assert.equal(counts.get(index), late && !ledger && index === 5 ? 2 : 1)
		for (const snapshot of data.snapshots) {
			assert.deepEqual(snapshot.requests, [])
			assert.equal(snapshot.state.pendingCount, 0)
			assert.equal(snapshot.outbox.entries.length, mode === 'red' && ledger ? 1 : 0)
		}
		const failed = data.outcomes.filter((o) => o.status !== 'resolved')
		if (mode === 'red' && ledger) {
			assert.equal(failed.length, 1)
			assert.equal(failed[0].index, 5)
			assert.equal(failed[0].code, 'WRITE_OUTCOME_UNKNOWN')
		} else assert.deepEqual(failed, [])
		for (const outcome of data.outcomes.filter((o) => o.status === 'resolved'))
			assert.equal(outcome.result, outcome.index)
		summary.push({
			sdk,
			ledger,
			mode,
			applications: data.snapshots.at(-1).server.length,
			failed,
			connects: connects.map((e) => ({ at: e.at, connection: e.connection, ...e.message })),
			replays,
		})
	}
}
writeFileSync(join(directory, 'verified-summary.json'), JSON.stringify(summary, null, 2))
console.log(`PASS: ${mode}; both SDKs, ledger/no-ledger, three restarts, 156 calls. ${directory}`)
