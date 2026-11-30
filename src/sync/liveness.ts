/** False is proof that the owning session is gone; undefined is no proof either way. */
export type SessionLiveness = {
 /** Persisted with the owner. A different capability must not claim proof of death. */
 readonly proof: string
 isAlive(owner: string): Promise<boolean | undefined>
 close(): Promise<void>
}
/** Memory cannot cross a process boundary. Expo uses this only under its single-app-instance contract. */
export function processSessions(proof: string) {
 const scopes = new Map<string, Set<string>>()
 return async (scope: string, owner: string): Promise<SessionLiveness> => {
  let alive = scopes.get(scope)
  if (!alive) scopes.set(scope, alive = new Set())
  alive.add(owner)
  return {
   proof,
   isAlive: async candidate => alive.has(candidate),
   async close() { alive.delete(owner) },
  }
 }
}
/** A lifetime lock is retained while a browser tab is frozen and released when it dies. */
export async function webSession(locks: Pick<LockManager, 'request'>, namespace: string, scope: string, owner: string): Promise<SessionLiveness> {
 const name = (id: string) => 'cvx-kit:sync-session:' + JSON.stringify([namespace, scope, id])
 let acquired!: () => void, failed!: Parameters<ConstructorParameters<typeof Promise<void>>[0]>[1], release!: () => void
 const ready = new Promise<void>((yes,no) => { acquired = yes; failed = no })
 const lifetime = new Promise<void>(yes => { release = yes })
 const holding = locks.request(name(owner), {ifAvailable:true}, async lock => {
  if (!lock) throw new Error('Sync session ownership lock is already held')
  acquired(); await lifetime
 })
 void holding.catch(failed)
 await ready
 return {
  proof: 'web-lock',
  isAlive: candidate => locks.request(name(candidate), {ifAvailable:true}, lock => !lock),
  async close() { release(); await holding },
 }
}
