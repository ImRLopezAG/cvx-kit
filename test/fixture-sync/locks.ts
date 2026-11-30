/* oxlint-disable anti-slop/no-runtime-typeof -- Web Locks has two callback overloads; this protocol fixture dispatches their actual function representation. */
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
  // SAFETY: callbacks in these tests inspect only the Lock name and exclusive mode.
  const lock = {name,mode:'exclusive'} as Lock
  try { return await run(lock) } finally { held.delete(name) }
 }
 // SAFETY: this fixture supports the exclusive lifetime and ifAvailable probe overloads used by adapters.
 return {request:request as LockManager['request']}
}
