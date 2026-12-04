// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, type KitClient } from '../src/sync'
import { storageKinds, testStorage } from './fixture-sync/stores'
const query = makeFunctionReference<'query', { id: string }, { _id: string }>('x:one')
for (const kind of storageKinds) test(`${kind}: one live collection per id, with explicit release before changing its caller args`, async () => {
 const storage = await testStorage(kind)
 let watches = 0
 const client: KitClient = { onUpdate(_ref, args, receive) { watches++; queueMicrotask(() => receive({ _id: args.id })); return Object.assign(() => { watches-- }, { unsubscribe() {}, getCurrentValue: () => undefined }) } }
 const kit = createKit({ client, scope: 'Alice', adapter: storage.store })
 try {
  const a = kit.collection({ id: 'detail', query, args: { id: 'a' } })
  const same = kit.collection({ id: 'detail', query, args: { id: 'a' } })
  expect(same).toBe(a)
  await a.preload(); await a.utils.awaitSync(); expect(watches).toBe(1)
  expect(() => kit.collection({ id: 'detail', query, args: { id: 'b' } })).toThrow(/release/)
  await a.utils.release(); expect(watches).toBe(0)
  expect(await storage.store.entries('Alice')).toHaveLength(1)
  expect(a.utils.getState().status).toBe('closed')
  const b = kit.collection({ id: 'detail', query, args: { id: 'b' } })
  expect(b).not.toBe(a); await b.preload(); await b.utils.awaitSync()
  expect(b.toArray.map(row => row._id)).toEqual(['b']); expect(watches).toBe(1)
 } finally { await kit.close(); await storage.cleanup() }
})
