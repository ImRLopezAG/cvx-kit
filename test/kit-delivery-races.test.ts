// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- Deterministic transport doubles intentionally erase generic Convex overloads and seed the exact durable record shapes exercised by these interleavings. */
import { expect, test, vi } from 'vite-plus/test'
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
   state.entries.push({ id: 'old', name: 'races:write', args: '{}', fingerprint: registration, createdAt: 1, clientKey: 'sync:local:old', collectionId: 'rows', targets: ['rows'], delivery: 'sent', sentBy: 'dead-owner', sentProof: 'test-lock' } as import('../src/sync/delivery').DeliveryWrite)
  })
  const client = {
   onUpdate(_ref: unknown, _args: unknown, deliver: (rows: object[]) => void) { queueMicrotask(() => deliver([])); return () => {} },
   query: async () => { fresh.resolve(); return read.promise },
   mutation: async () => { calls++; return 'ok' },
  // SAFETY: the controlled transport only handles the native references declared by this fixture.
  } as unknown as KitClient
  const collection = kitCollection({ id: 'rows', query, client, scope: 'Alice', adapter: { ...gate.adapter, openSession: stage === 'fresh' ? async () => ({proof:'test-lock',isAlive:async()=>false,close:async()=>{}}) : gate.adapter.openSession },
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
   state.entries.push({id:'old',name:'races:write',args:'{}',fingerprint:registration,createdAt:1,clientKey:'sync:local:old',collectionId:'rows',targets:['rows'],delivery:'sent',sentBy:'dead-owner',sentProof:'test-lock'} as import('../src/sync/delivery').DeliveryWrite)
  })
  const rows = landed ? [{_id:identity === 'temporary' ? 'server-id' : 'client-key',name:'created'}] : []
  let calls = 0
  const client = {
   onUpdate(_ref: unknown, _args: unknown, deliver: (rows: object[]) => void) {queueMicrotask(() => deliver(rows));return () => {}},
   query: async () => rows,
   mutation: async () => { calls++; return 'server-id' },
  // SAFETY: this transport handles only the row fixtures and native refs declared here.
  } as unknown as KitClient
  const collection = kitCollection({id:'rows',query,client,scope:'Alice',adapter:{...storage.store,openSession:async()=>({proof:'test-lock',isAlive:async()=>false,close:async()=>{}})},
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

for (const kind of storageKinds) for (const ownerState of ['alive', 'dead', 'unknown'] as const)
for (const effect of ['present', 'absent'] as const) {
 test(`${kind}: a peer started before admission treats ${ownerState} sent owner with effect ${effect} conservatively`, async () => {
  const storage = await testStorage(kind)
  const pending = deferred<string>()
  let calls = 0
  const adapter = { ...storage.store,
   openSession: ownerState === 'unknown' ? undefined : async () => ({proof:'test-lock',isAlive:async () => ownerState === 'alive',close:async () => {}}),
  }
  const makeClient = () => ({
   onUpdate(_ref:unknown,_args:unknown,deliver:(rows:object[])=>void){queueMicrotask(()=>deliver([]));return()=>{}},
   query:async()=>[],
   mutation:async()=>{calls++;return calls === 1 ? pending.promise : 'replayed'},
  // SAFETY: controlled native transport for these two declared fixture refs.
  }) as unknown as KitClient
  const options={id:'rows',query,scope:'Alice',adapter,mutations:{write:{mutation,landed:()=>effect==='present'}},writes:{retryMs:100000}}
  const a=kitCollection({...options,client:makeClient()}), b=kitCollection({...options,client:makeClient()})
  await Promise.all([a.preload(),b.preload()])
  await Promise.all([a.utils.flushWrites(),b.utils.flushWrites()])
  void a.mutations.write({}).catch(()=>{})
  await expect.poll(()=>calls).toBe(1)
  // A frozen tab retains its liveness lock but cannot renew its expiring delivery lease.
  await storage.store.outbox!('Alice',state=>{for(const entry of state.entries)entry.leaseUntil=0})
  await b.utils.flushWrites()
  expect(calls).toBe(effect==='absent' && ownerState==='dead' ? 2 : 1)
  expect(b.utils.getWriteState().pending.map(w=>w.status)).toEqual(effect==='absent' && ownerState!=='dead' ? ['uncertain'] : [])
  pending.resolve('original')
  await a.utils.close(); await b.utils.close(); await storage.cleanup()
 })
}

for(const kind of storageKinds) test(`${kind}: an owner without matching liveness proof is never assumed dead`,async()=>{
 const storage=await testStorage(kind)
 await storage.store.outbox!('Alice',state=>state.entries.push({id:'legacy',name:'races:write',args:'{}',fingerprint:registration,createdAt:1,clientKey:'sync:local:legacy',collectionId:'rows',targets:['rows'],delivery:'sent',sentBy:'unlocked-owner'} as import('../src/sync/delivery').DeliveryWrite))
 let calls=0
 const adapter={...storage.store,openSession:async()=>({proof:'test-lock',isAlive:async()=>false,close:async()=>{}})}
 const client={onUpdate(_r:unknown,_a:unknown,deliver:(rows:object[])=>void){queueMicrotask(()=>deliver([]));return()=>{}},query:async()=>[],mutation:async()=>{calls++;return 'bad'}} as unknown as KitClient
 const c=kitCollection({id:'rows',query,scope:'Alice',adapter,client,mutations:{write:{mutation,landed:()=>false}}})
 await c.preload();await c.utils.flushWrites()
 expect(calls).toBe(0)
 expect(c.utils.getWriteState().pending.map(w=>w.status)).toEqual(['uncertain'])
 await c.utils.close();await storage.cleanup()
})


for(const kind of storageKinds) test(`${kind}: an unresolved native call renews its delivery lease`,async()=>{
 const storage=await testStorage(kind),pending=deferred<string>()
 let calls=0
 const client={onUpdate(_r:unknown,_a:unknown,deliver:(rows:object[])=>void){queueMicrotask(()=>deliver([]));return()=>{}},mutation:async()=>{calls++;return pending.promise}} as unknown as KitClient
 const c=kitCollection({id:'rows',query,scope:'Alice',client,adapter:storage.store,mutations:{write:mutation}})
 await c.preload();await c.utils.awaitSync()
 vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']})
 try {
  void c.mutations.write({}).catch(()=>{})
  while(calls===0) await new Promise<void>(resolve=>setImmediate(resolve))
  const before=await storage.store.outbox!('Alice',s=>s.entries[0].leaseUntil!)
  await vi.advanceTimersByTimeAsync(10000)
  // Let real IndexedDB/SQLite completion tasks settle after the heartbeat.
  for(let i=0;i<10;i++) await new Promise<void>(resolve=>setImmediate(resolve))
  expect(await storage.store.outbox!('Alice',s=>s.entries[0].leaseUntil!)).toBe(before+10000)
  expect(calls).toBe(1)
  await c.utils.close()
 } finally { vi.useRealTimers();await storage.cleanup() }
})

for(const kind of storageKinds) for(const serverLedger of [false,true]) test(`${kind}: explicit retry replaces only a settled ambiguous rejection, ledger=${serverLedger}`,async()=>{
 const storage=await testStorage(kind)
 let online=true
 const attempts: Record<string, unknown>[]=[]
 const client={onUpdate(_r:unknown,_a:unknown,deliver:(rows:object[])=>void){queueMicrotask(()=>deliver([]));return()=>{}},connectionState:()=>({isWebSocketConnected:online}),mutation:async(_r:unknown,args:Record<string,unknown>)=>{attempts.push(args);if(attempts.length===1){online=false;throw new Error('connection lost')}return 'accepted'}} as unknown as KitClient
 const c=kitCollection({id:'rows',query,scope:'Alice',adapter:storage.store,client,serverLedger,mutations:{write:mutation}})
 await c.preload()
 const outcome=c.mutations.write({}).then(result=>({result}),error=>({error}))
 await expect.poll(()=>c.utils.getWriteState().pending[0]?.status).toBe('uncertain')
 const id=c.utils.getWriteState().pending[0].id
 online=true
 await c.utils.retryWrite(id)
 await c.utils.flushWrites().catch(()=>{})
 expect(attempts).toHaveLength(2)
 if(serverLedger)expect(attempts[1]._sync).toEqual(attempts[0]._sync)
 expect(await outcome).toEqual({result:'accepted'})
 expect(c.utils.getWriteState().pendingCount).toBe(0)
 await c.utils.close();await storage.cleanup()
})
for(const kind of storageKinds) test(`${kind}: retry of a terminal failure tells the host to issue a new mutation`,async()=>{
 const storage=await testStorage(kind)
 let calls=0
 const client={onUpdate(_r:unknown,_a:unknown,deliver:(rows:object[])=>void){queueMicrotask(()=>deliver([]));return()=>{}},mutation:async()=>{calls++;throw new Error('business rejection')}} as unknown as KitClient
 const c=kitCollection({id:'rows',query,scope:'Alice',adapter:storage.store,client,mutations:{write:mutation}})
 await c.preload();await expect(c.mutations.write({})).rejects.toThrow('business rejection')
 const failed=c.utils.getWriteState().failed[0]
 await expect(c.utils.retryWrite(failed.id)).rejects.toThrow('named mutation')
 expect(calls).toBe(1)
 await c.utils.close();await storage.cleanup()
})

for(const kind of storageKinds) test(`${kind}: prediction errors are observable and partial edits roll back while the command succeeds`,async()=>{
 const storage=await testStorage(kind), sent=deferred<string>()
 let calls=0
 const rows=[{_id:'row',name:'before'}]
 const client={onUpdate(_r:unknown,_a:unknown,deliver:(rows:object[])=>void){queueMicrotask(()=>deliver(rows));return()=>{}},query:async()=>rows,mutation:async()=>{calls++;return sent.promise}} as unknown as KitClient
 const c=kitCollection({id:'rows',query,scope:'Alice',adapter:storage.store,client,mutations:{write:{mutation,optimistic(_args,tx){tx.update('row',draft=>{draft.name='partial'});throw new Error('prediction broke')}}}})
 await c.preload();await c.utils.awaitSync()
 const outcome=c.mutations.write({})
 await expect.poll(()=>calls).toBe(1)
 expect(c.toArray.map(r=>r.name)).toEqual(['before'])
 expect(c.utils.getWriteState()).toMatchObject({predictionErrors:[{message:'prediction broke'}]})
 sent.resolve('accepted')
 expect(await outcome).toBe('accepted')
 await c.utils.flushWrites()
 expect(c.utils.getWriteState()).toMatchObject({predictionErrors:[{message:'prediction broke'}]})
 await c.utils.close();await storage.cleanup()
})
