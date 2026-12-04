// @vitest-environment node
import {expect,test} from 'vite-plus/test'
import type {SyncPersistence} from '../src/sync'
import {deliveryQueue, type DeliveryDefinition} from '../src/sync/delivery'
import {testStorage} from './fixture-sync/stores'
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:Error)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});void promise.catch(()=>{});return {promise,resolve,reject}}
// Shared delivery logic: memory and IndexedDB alternate per test.
for(const kind of ['indexeddb'] as const) {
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

for(const kind of ['memory'] as const) for(const phase of ['pending','acknowledgement'] as const) test(`${kind}: retry preserves a ${phase} native call`,async()=>{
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

for(const kind of ['indexeddb'] as const) test(`${kind}: discard while refusal holds the queue permanently removes the write`,async()=>{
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

for(const kind of ['memory'] as const) test(`${kind}: purge notifies subscribers after prediction diagnostics clear`,async()=>{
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

for (const kind of ['indexeddb'] as const) for (const operation of ['purge', 'discard'] as const)
 test(`${kind}: failed ${operation} keeps the durable caller available to reopened delivery`, async () => {
  const storage = await testStorage(kind), callerOwner = {}
  let fail = false, calls = 0, outcome = 'pending'
  const adapter: SyncPersistence = { ...storage.store, async outbox(scope, change, select) {
   if (fail) { fail = false; throw new Error('durable removal unavailable') }
   return storage.store.outbox!(scope, change, select)
  } }
  const options = { storage: adapter, callerOwner, scope: 'failed-removal', online: () => false,
   execute: async () => { calls++; return 'native result' }, ledger: <T>(f: () => Promise<T>) => f() }
  const q = deliveryQueue(options)
  const definition: DeliveryDefinition = { targets: new Set(['rows']), activate: (_a, _id, answer) => answer(), landed: async () => false, confirmed() {} }
  q.register('write', definition)
  await q.flush()
  const reply = q.enqueue('write', 'x:write', {})
  void reply.then(value => { outcome = String(value) }, cause => { outcome = String(cause) })
  await q.flush()
  const id = q.state().pending[0].id
  fail = true
  await expect(operation === 'purge' ? q.purge() : q.discardWrite(id)).rejects.toThrow('durable removal unavailable')
  expect(outcome).toBe('pending')
  expect(await storage.store.outbox!('failed-removal', state => state.entries)).toHaveLength(1)
  expect(calls).toBe(0)
  await q.close()
  const reopened = deliveryQueue({ ...options, online: () => true })
  reopened.register('write', definition)
  await reopened.flush()
  await expect(reply).resolves.toBe('native result')
  expect(calls).toBe(1)
  expect(await storage.store.outbox!('failed-removal', state => state.entries)).toHaveLength(0)
  await reopened.close()
  await storage.cleanup()
 })
