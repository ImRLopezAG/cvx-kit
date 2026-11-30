// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient, type SyncPersistence } from '../src/sync'
import { type SyncOutboxState } from '../src/sync/outbox-state'
import { storageKinds, testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string; name: string }[]>('races:list')
const mutation = makeFunctionReference<'mutation', {}, string>('races:write')
const registration = 'rows\nwrite\nraces:write'
function deferred<T>() {
 let resolve!: (value: T) => void
 const promise = new Promise<T>(yes => { resolve = yes })
 return { promise, resolve }
}
function gated(store: SyncPersistence) {
 let predicate: ((before: SyncOutboxState, after: SyncOutboxState) => boolean) | undefined
 const entered = deferred<void>(), released = deferred<void>()
 const adapter: SyncPersistence = {
  ...store,
  async outbox(scope, change, selection) {
   let pause = false
   const result = await store.outbox!(scope, state => {
    const before = structuredClone(state), answer = change(state)
    if (predicate?.(before, state)) { predicate = undefined; pause = true }
    return answer
   }, selection)
   if (pause) { entered.resolve(); await released.promise }
   return result
  },
 }
 return { adapter, entered: entered.promise, release: () => released.resolve(), arm: (p: NonNullable<typeof predicate>) => { predicate = p } }
}
for (const kind of storageKinds) for (const operation of ['purge', 'discard', 'close'] as const)
for (const stage of ['fresh', 'claim', 'admission', 'sent', 'ack'] as const) {
 test(`${kind}: ${operation} fences ${stage} before another native handoff or acknowledgement`, async () => {
  const storage = await testStorage(kind), gate = gated(storage.store)
  const fresh = deferred<void>(), read = deferred<{ _id: string; name: string }[]>()
  let calls = 0
  if (stage === 'fresh') await storage.store.outbox!('Alice', state => {
   state.entries.push({ id: 'old', name: 'races:write', args: '{}', fingerprint: registration, createdAt: 1, clientKey: 'sync:local:old', collectionId: 'rows', targets: ['rows'], delivery: 'sent' } as import('../src/sync/delivery').DeliveryWrite)
  })
  const client = {
   onUpdate(_ref: unknown, _args: unknown, deliver: (rows: object[]) => void) { queueMicrotask(() => deliver([])); return () => {} },
   query: async () => { fresh.resolve(); return read.promise },
   mutation: async () => { calls++; return 'ok' },
  // SAFETY: the controlled transport only handles the native references declared by this fixture.
  } as unknown as KitClient
  const collection = kitCollection({ id: 'rows', query, client, scope: 'Alice', adapter: gate.adapter,
   mutations: { write: { mutation, landed: () => false } }, writes: { retryMs: 100000 } })
  await collection.preload()
  let outcome: Promise<string> | undefined
  if (stage === 'fresh') await fresh.promise
  else {
   await collection.utils.awaitSync()
   gate.arm((before, after) => {
    const a = before.entries[0], b = after.entries[0]
    if (stage === 'admission') return !a && !!b
    if (stage === 'claim') return !!a && !!b && !a.owner && !!b.owner
    if (stage === 'sent') return !!a && !!b && (a as { delivery?: string }).delivery === 'queued' && (b as { delivery?: string }).delivery === 'sent'
    return !!a && !b
   })
   outcome = collection.mutations.write({})
   void outcome.catch(() => {})
   await gate.entered
  }
  const id = collection.utils.getWriteState().pending[0]!.id
  const cancellation = operation === 'purge' ? collection.utils.purge() : operation === 'close' ? collection.utils.close() : collection.utils.discardWrite(id)
  gate.release()
  if (stage === 'fresh') {
   if (operation !== 'discard') await cancellation
   read.resolve([])
  }
  await cancellation
  read.resolve([])
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(calls).toBe(stage === 'ack' ? 1 : 0)
  if (outcome) await expect(outcome).rejects.toThrow()
  if (operation !== 'close') expect(await storage.store.outbox!('Alice', state => state.entries)).toEqual([])
  await collection.utils.close()
  await storage.cleanup()
 })
}

for (const kind of storageKinds) for (const landed of [true, false]) for (const identity of ['temporary', 'app-key'] as const) {
 test(`${kind}: interrupted ${identity} insert ${landed ? 'landed' : 'lost'} is ${identity === 'temporary' ? 'uncertain' : 'decidable'}`, async () => {
  const storage = await testStorage(kind)
  await storage.store.outbox!('Alice', state => {
   state.entries.push({id:'old',name:'races:write',args:'{}',fingerprint:registration,createdAt:1,clientKey:'sync:local:old',collectionId:'rows',targets:['rows'],delivery:'sent'} as import('../src/sync/delivery').DeliveryWrite)
  })
  const rows = landed ? [{_id:identity === 'temporary' ? 'server-id' : 'client-key',name:'created'}] : []
  let calls = 0
  const client = {
   onUpdate(_ref: unknown, _args: unknown, deliver: (rows: object[]) => void) {queueMicrotask(() => deliver(rows));return () => {}},
   query: async () => rows,
   mutation: async () => { calls++; return 'server-id' },
  // SAFETY: this transport handles only the row fixtures and native refs declared here.
  } as unknown as KitClient
  const collection = kitCollection({id:'rows',query,client,scope:'Alice',adapter:storage.store,
   mutations:{write:{mutation,optimistic(_args,tx){tx.insert({_id:identity === 'temporary' ? tx.localId() : 'client-key',name:'created'})}}}})
  await collection.preload()
  await collection.utils.flushWrites()
  expect(calls).toBe(identity === 'temporary' || landed ? 0 : 1)
  if (identity === 'temporary') expect(collection.utils.getWriteState().pending.map(w => w.status)).toEqual(['uncertain'])
  else expect(collection.utils.getWriteState().pendingCount).toBe(0)
  await collection.utils.close()
  await storage.cleanup()
 })
}
