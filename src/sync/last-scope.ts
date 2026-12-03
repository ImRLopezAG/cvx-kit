type ScopeStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
/** A convenience hint, never an authorization proof. Clear it on logout. */
export function lastKnownScope(options: { deployment: string; viewer: string; storage?: ScopeStorage }) {
 const key = 'cvx-kit:last-scope:' + JSON.stringify([options.deployment, options.viewer])
 const storage = () => options.storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage)
 return {
  read: (): string | undefined => storage()?.getItem(key) ?? undefined,
  write: (scope: string): void => { storage()?.setItem(key, scope) },
  clear: (): void => { storage()?.removeItem(key) },
 }
}
