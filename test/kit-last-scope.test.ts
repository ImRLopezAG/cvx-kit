// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { lastKnownScope } from '../src/sync'

test('last-known scope partitions deployment and viewer and clears on logout', () => {
 const rows = new Map<string, string>()
 const storage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value) }, removeItem: (key: string) => { rows.delete(key) } }
 const a = lastKnownScope({ deployment: 'prod', viewer: 'Alice', storage })
 expect(a.read()).toBeUndefined(); a.write('Alice:tenant:grants-v1')
 expect(a.read()).toBe('Alice:tenant:grants-v1')
 expect(lastKnownScope({ deployment: 'prod', viewer: 'Bob', storage }).read()).toBeUndefined()
 expect(lastKnownScope({ deployment: 'dev', viewer: 'Alice', storage }).read()).toBeUndefined()
 a.clear(); expect(a.read()).toBeUndefined()
})
