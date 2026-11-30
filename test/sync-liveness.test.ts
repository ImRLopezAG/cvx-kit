// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { indexedDbAdapter } from '../src/sync/browser'
import { IDBFactory } from 'fake-indexeddb'
import { testLocks } from './fixture-sync/locks'
import { testStorage } from './fixture-sync/stores'

for(const kind of ['memory','expo'] as const) test(`${kind}: process session lifetime distinguishes an active and closed owner`, async()=>{
 const storage=await testStorage(kind)
 const a=await storage.store.openSession!('scope','a'),b=await storage.store.openSession!('scope','b')
 expect(await b.isAlive('a')).toBe(true)
 await a.close()
 expect(await b.isAlive('a')).toBe(false)
 expect(await b.isAlive('previous-process')).toBe(false)
 await b.close();await storage.cleanup()
})
test('browser Web Lock survives a suspended owner and closing releases it across connections',async()=>{
 const factory=new IDBFactory(),locks=testLocks(),name=crypto.randomUUID()
 const a=await indexedDbAdapter({indexedDB:factory,name,locks}),b=await indexedDbAdapter({indexedDB:factory,name,locks})
 const owner=await a.openSession!('scope','owner'),peer=await b.openSession!('scope','peer')
 expect(await peer.isAlive('owner')).toBe(true)
 await new Promise(resolve=>setTimeout(resolve,5))
 expect(await peer.isAlive('owner')).toBe(true)
 await owner.close()
 expect(await peer.isAlive('owner')).toBe(false)
 await peer.close();await a.close();await b.close()
})
