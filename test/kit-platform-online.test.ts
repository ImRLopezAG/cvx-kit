// @vitest-environment node
import { expect, test, vi } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { kitCollection, type KitClient } from '../src/sync'

test('browser offline signal fences native sends even before the Convex socket reports disconnect', async () => {
 const events = new EventTarget()
 let online = true, calls = 0
 vi.stubGlobal('navigator', { get onLine() { return online } })
 vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
 vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events))
 const client: KitClient = {
  onUpdate(_ref, _args, receive) { queueMicrotask(() => receive([{ _id: 'one', name: 'saved' }])); return Object.assign(() => {}, { unsubscribe() {}, getCurrentValue: () => undefined }) },
  connectionState: () => ({ isWebSocketConnected: true }),
  // SAFETY: this fixture declares only the null-result save mutation.
  mutation: (async () => { calls++; return null }) as NonNullable<KitClient['mutation']>,
 }
 const c = kitCollection({ id: 'rows', scope: 'Alice', client, query: makeFunctionReference<'query', {}, { _id: string; name: string }[]>('x:list'), mutations: { save: makeFunctionReference<'mutation', {}, null>('x:save') } })
 try {
  await c.preload(); await c.utils.awaitSync()
  expect(c.utils.getState().status).toBe('live')
  online = false; events.dispatchEvent(new Event('offline'))
  expect(c.utils.getState().status).toBe('stale')
  expect(c.utils.getWriteState().online).toBe(false)
  const result = c.mutations.save(); void result.catch(() => {})
  await c.utils.flushWrites()
  expect(calls).toBe(0)
  online = true; events.dispatchEvent(new Event('online'))
  await result; await c.utils.flushWrites()
  expect(calls).toBe(1)
 } finally { await c.utils.close(); vi.unstubAllGlobals() }
})
