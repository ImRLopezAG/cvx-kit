/** Platform offline is a veto, never proof that a network request will succeed. */
export function platformOnline(): boolean {
 return typeof navigator === 'undefined' || navigator.onLine !== false
}

export function subscribePlatformOnline(changed: () => void): () => void {
 // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Feature detection at the browser/Node platform boundary.
 if (typeof globalThis.addEventListener !== 'function') return () => {}
 globalThis.addEventListener('online', changed)
 globalThis.addEventListener('offline', changed)
 return () => {
  globalThis.removeEventListener('online', changed)
  globalThis.removeEventListener('offline', changed)
 }
}
