// @vitest-environment node
import {expect,test} from 'vite-plus/test'
import type {SyncPersistence} from '../src/sync'
import {deliveryQueue,type DeliveryDefinition} from '../src/sync/delivery'
import {storageKinds,testStorage} from './fixture-sync/stores'
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:Error)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});void promise.catch(()=>{});return {promise,resolve,reject}}
for(const kind of storageKinds) {
 test(`${kind}: hold during admission settles the unadmitted caller`,async()=>{
  const storage=await testStorage(kind),entered=deferred<void>(),release=deferred<void>()
  let pause=false,calls=0
  const adapter:SyncPersistence={...storage.store,async outbox(scope,change,selection){if(pause){pause=false;entered.resolve();await release.promise}return storage.store.outbox!(scope,change,selection)}}
  const q=deliveryQueue({storage:adapter,scope:'hold',online:()=>true,execute:async()=>{calls++;return null},ledger:action=>action()})
  q.register('write',{targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}})
  await q.flush();pause=true
  let settled=false
  void q.enqueue('write','write',{}).finally(()=>{settled=true}).catch(()=>{})
  await entered.promise;q.hold();release.resolve();await q.flush()
  expect(settled).toBe(true)
  expect(q.state().pending).toEqual([])
  expect(calls).toBe(0)
  await q.close();await storage.cleanup()
 })
 test(`${kind}: discard while terminal rejection waits for storage cannot recreate a failed row`,async()=>{
  const storage=await testStorage(kind),entered=deferred<void>(),release=deferred<void>(),call=deferred<null>()
  let pause=false,calls=0
  const adapter:SyncPersistence={...storage.store,async outbox(scope,change,selection){if(pause){pause=false;entered.resolve();await release.promise}return storage.store.outbox!(scope,change,selection)}}
  const q=deliveryQueue({storage:adapter,scope:'discard',online:()=>true,execute:async()=>{calls++;return call.promise},ledger:action=>action()})
  q.register('write',{targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}})
  await q.flush();void q.enqueue('write','write',{}).catch(()=>{})
  await expect.poll(()=>calls).toBe(1)
  const id=q.state().pending[0].id
  pause=true;call.reject(new Error('server rejection'));await entered.promise
  const discarding=q.discardWrite(id);release.resolve();await discarding;await q.flush()
  expect(q.state().failed).toEqual([])
  expect(q.state().pending).toEqual([])
  await q.close();await storage.cleanup()
 })
}

for(const kind of storageKinds) test(`${kind}: lifetime ownership acquisition recovers without an unsafe handoff`,async()=>{
 const storage=await testStorage(kind)
 let fail=true,calls=0
 const q=deliveryQueue({storage:{...storage.store,async openSession(){if(fail)throw new Error('lock unavailable');return {proof:'test-lock',isAlive:async()=>true,close:async()=>{}}}},scope:'ownership',online:()=>true,execute:async()=>{calls++;return null},ledger:action=>action()})
 q.register('write',{targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}})
 await expect(q.flush()).rejects.toThrow('lock unavailable')
 const outcome=q.enqueue('write','write',{})
 expect(calls).toBe(0)
 fail=false
 await q.retry()
 expect(await outcome).toBe(null)
 expect(calls).toBe(1)
 await q.close();await storage.cleanup()
})

for(const kind of storageKinds) for(const phase of ['pending','acknowledgement'] as const) test(`${kind}: retry preserves a ${phase} native call`,async()=>{
 const storage=await testStorage(kind),call=deferred<null>()
 let calls=0,failAck=phase==='acknowledgement'
 const adapter:SyncPersistence={...storage.store,async outbox(scope,change,selection){return storage.store.outbox!(scope,state=>{const count=state.entries.length;const answer=change(state);if(failAck && count && !state.entries.length){failAck=false;throw new Error('ack unavailable')}return answer},selection)}}
 const q=deliveryQueue({storage:adapter,scope:'retry',online:()=>true,execute:async()=>{calls++;return call.promise},ledger:action=>action(),retryMs:100000})
 q.register('write',{targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}})
 await q.flush();const outcome=q.enqueue('write','write',{})
 await expect.poll(()=>calls).toBe(1)
 const id=q.state().pending[0].id
 if(phase==='acknowledgement'){call.resolve(null);await expect.poll(()=>String(q.state().error)).toContain('ack unavailable')}
 await q.retryWrite(id)
 call.resolve(null);await q.flush()
 expect(await outcome).toBe(null)
 expect(calls).toBe(1)
 await q.close();await storage.cleanup()
})

for(const kind of storageKinds.filter(k=>k!=='node')) for(const discard of [false,true]) test(`${kind}: discarded=${discard}: closing the collection retains ownership while its native call can still land`,async()=>{
 const storage=await testStorage(kind),call=deferred<null>()
 let calls=0
 const config={storage:storage.store,scope:'closed-native',online:()=>true,execute:async()=>{calls++;return calls===1?call.promise:null},ledger:<T>(action:()=>Promise<T>)=>action(),retryMs:100000}
 const a=deliveryQueue(config),b=deliveryQueue(config)
 const definition:DeliveryDefinition={targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}}
 a.register('write',definition);b.register('write',definition)
 await a.flush();await b.flush();void a.enqueue('write','write',{}).catch(()=>{})
 await expect.poll(()=>calls).toBe(1)
 // SAFETY: the only stored record was admitted by this delivery queue.
 const saved=await storage.store.outbox!('closed-native',state=>structuredClone(state.entries[0])) as import('../src/sync/delivery').DeliveryWrite
 if(discard) await a.discardWrite(saved.id)
 await a.close()
 if(discard) {
  const probe=await storage.store.openSession!('closed-native','observer')
  expect(await probe.isAlive(saved.sentBy!)).toBe(true)
  call.resolve(null)
  await expect.poll(()=>probe.isAlive(saved.sentBy!)).toBe(false)
  await probe.close();await b.close();await storage.cleanup();return
 }
 await storage.store.outbox!('closed-native',state=>{for(const row of state.entries)row.leaseUntil=0})
 await b.flush()
 expect(calls).toBe(1)
 expect(b.state().pending.map(w=>w.status)).toEqual(['uncertain'])
 call.resolve(null);await b.close();await storage.cleanup()
})

for(const kind of storageKinds) test(`${kind}: discard while refusal holds the queue permanently removes the write`,async()=>{
 const storage=await testStorage(kind)
 let online=false,calls=0
 const q=deliveryQueue({storage:storage.store,scope:'held-discard',online:()=>online,execute:async()=>{calls++;return null},ledger:action=>action()})
 q.register('write',{targets:new Set(['rows']),activate:(_a,_id,answer)=>answer(),landed:async()=>false,confirmed(){}})
 await q.flush();void q.enqueue('write','write',{}).catch(()=>{});await q.flush()
 const id=q.state().pending[0].id
 q.hold();await q.flush();await q.discardWrite(id)
 expect(q.state().pending).toEqual([])
 online=true;await q.resume();await q.flush()
 expect(calls).toBe(0)
 await q.close();await storage.cleanup()
})

for(const kind of storageKinds) test(`${kind}: purge notifies subscribers after prediction diagnostics clear`,async()=>{
 const storage=await testStorage(kind)
 const q=deliveryQueue({storage:storage.store,scope:'diagnostics',online:()=>true,execute:async()=>null,ledger:action=>action()})
 q.register('write',{targets:new Set(['rows']),activate:(_a,_id,answer,_retry,report)=>{report(new Error('bad prediction'));return answer()},landed:async()=>false,confirmed(){}})
 await q.flush();await q.enqueue('write','write',{});await q.flush()
 let observed=q.state()
 const unsubscribe=q.subscribe(()=>{observed=q.state()})
 expect(observed.predictionErrors).toHaveLength(1)
 await q.purge()
 expect(observed.predictionErrors).toEqual([])
 unsubscribe();await q.close();await storage.cleanup()
})
