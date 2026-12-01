import assert from 'node:assert/strict'
import {
	makeFunctionReference,
	type FunctionReference,
	type FunctionReturnType,
} from 'convex/server'
import { kitCollection, memoryAdapter, type SyncPersistence } from '../../src/sync'

let online = false,
	reads = 0,
	transactions = 0,
	sends = 0
const raw = memoryAdapter()
const adapter: SyncPersistence = {
	...raw,
	outbox: (...args) => {
		transactions++
		return raw.outbox!(...args)
	},
}
const client = {
	// oxlint-disable-next-line anti-slop/no-unknown-parameters -- The generic SDK callback is restricted to this fixture's single rows query.
	onUpdate(_ref: unknown, _args: unknown, receive: (rows: { _id: string }[]) => void) {
		queueMicrotask(() => receive([{ _id: 'a' }]))
		const off = () => {}
		return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
	},
	connectionState: () => {
		reads++
		return { isWebSocketConnected: online }
	},
	mutation: async <M extends FunctionReference<'mutation'>>() => {
		sends++
		// SAFETY: this fixture only exposes the null-returning idle:write mutation.
		return null as FunctionReturnType<M>
	},
}
const options = {
	id: 'rows',
	scope: 'A',
	adapter,
	client,
	query: makeFunctionReference<'query', {}, { _id: string }[]>('idle:rows'),
	mutations: { write: makeFunctionReference<'mutation', {}, null>('idle:write') },
}
const first = kitCollection(options)
await first.preload()
const proposal = first.mutations.write({}).catch((error: Error & { code?: string }) => error)
await first.utils.flushWrites()
console.log('offline flush settled')
const before = { reads, transactions }
await new Promise((resolve) => setTimeout(resolve, 50))
assert.ok(reads - before.reads < 20, 'offline queue repeatedly checked connectivity')
assert.ok(transactions - before.transactions < 5, 'offline queue repeatedly accessed storage')
await first.utils.close()
console.log('close settled')
const closed = { reads, transactions }
await new Promise((resolve) => setTimeout(resolve, 50))
assert.ok(reads - closed.reads < 5, 'closed queue repeatedly checked connectivity')
assert.ok(transactions - closed.transactions < 5, 'closed queue repeatedly accessed storage')
console.log('idle work bounded')
const result = await proposal
assert.equal(result?.code, 'WRITE_STORED_ON_CLOSE')
console.log('caller settled')
online = true
const second = kitCollection(options)
await second.preload()
await second.utils.flushWrites()
assert.equal(sends, 1)
await second.utils.close()
console.log('replayed once')
