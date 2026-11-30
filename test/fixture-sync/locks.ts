/** Web Locks protocol fixture: an unresolved callback retains ownership, independent of clocks. */
export function testLocks(): Pick<LockManager, 'request'> {
 const held = new Set<string>()
 const request = async (name: string, options: LockOptions | LockGrantedCallback<unknown>, callback?: LockGrantedCallback<unknown>) => {
  const run = typeof options === 'function' ? options : callback!
  if (held.has(name)) {
   if (typeof options !== 'function' && options.ifAvailable) return run(null)
   throw new Error('Fixture only permits unique lifetime lock names')
  }
  held.add(name)
  try { return await run({name,mode:'exclusive'} as Lock) } finally { held.delete(name) }
 }
 // SAFETY: this fixture supports the exclusive lifetime and ifAvailable probe overloads used by adapters.
 return {request:request as LockManager['request']}
}
