# Sync (experimental)

`cvx-kit/sync` adds local-first reads to a client with TanStack DB. Install the optional
`@tanstack/db` and `@tanstack/convex-db-collection` peers at `1.0.0-rc.1.5` or a compatible version.
The core imports no React or platform storage. Existing server entries do not load sync.

```ts
import { createSync, createMemoryPersistence } from 'cvx-kit/sync'

const persistence = createMemoryPersistence()
const sync = createSync({
	client, // ConvexClient or ConvexReactClient
	scope: 'deployment/viewer/effective-grants-v1',
	persistence,
})
const byId = sync.one(api.projects.byId)
const active = sync.list(api.projects.list)({ status: 'active' })
const browse = sync.paginated(api.projects.page, { pageSize: 25 })
const first = browse.page({ status: 'active' })
await active.preload()
const rows = active.toArray
const state = active.utils.getState()
await active.utils.awaitSync()
await sync.close()
```

Arguments and rows are inferred from the real Convex reference. Identical canonical arguments
share a collection within a session, including across resource declarations. Object field order
is canonical; array order matters. Documents use `_id`. Lists of projections need
`{ getKey: row => row.stableKey }`. Singletons and exact pages use query-scoped slots.
Use `{ version: 'projection-v2', order: 'due-asc' }` to separate incompatible resource shapes.
Server sort arguments also participate in identity. Increment the version when changing a
projection or custom key semantics.

`one(ref)(args)` yields a single-result collection. A live `null` produces zero rows.
`list(ref)(args)` yields a list collection. `paginated(ref, { pageSize }).page(args, cursor?)`
yields a single-result collection containing the whole pagination result. The default cursor is
`null`. The result retains row order, continuation, exhaustion and split metadata together.
Only use continuations for the same query and arguments. Treat every cursor as opaque.
An empty continuation can be terminal. Inspect `isDone` before asking for another page.
Split handoff and infinite grids are not implemented.

`utils.getState()` distinguishes `loading`, `historical`, `live`, `error` and `closed`.
`empty` is undefined before an answer, and otherwise describes whether that result has rows.
An empty partial page does not establish an exhausted dataset. A restored empty result is
historical and known empty as of its saved snapshot. A slower restore cannot replace a server
answer. Historical rows do not establish current authorisation. Convex updates replace rows in
the same collection. An error clears the visible result and attempts to delete its saved snapshot.
An unanswered notification (`undefined`) cannot truncate historical rows. A server's empty list
is an authoritative result and replaces the saved list.
`utils.awaitSync()` waits for the first server answer and queued
persistence work; it can remain pending while offline. Storage failures are exposed through
`persistenceError`. `preload()` alone does not prove a durable write.
Each collection subscription gets a new readiness promise. After collection cleanup and preload,
`awaitSync()` waits for that subscription's server answer, even when a saved result is available.

Restored snapshots are checked before a collection transaction. A singleton must be an object
or null. A list must contain objects. A page must have object rows, a boolean `isDone`, a string
`continueCursor` and valid optional split metadata. Invalid envelopes are ignored, reported through
`persistenceError` and scheduled for removal. Until a server answer, the collection stays loading.
These checks do not validate projection fields. An object with the wrong application fields can
still pass the singleton check; full projection validation needs a future validator seam.

An invalid cursor restarts that collection from the head, attempts to delete its saved page and sets
`restarted: true`. The recovered head is not saved under the invalid page's identity.
Direct `CursorError` codes and transported `ConvexError.data.code === 'invalid-cursor'` are
recognized. Endpoints must project cursor errors with `queryFailureContract` for structured
recovery across a real Convex transport. Plain server error messages are not parsed.

Scope is trusted host input. Establish deployment, viewer and effective grants before opening
it. On account or permission changes, stop rendering the previous session and close or purge it
before constructing the next one. `await sync.purge()` immediately closes its active sources,
then attempts to delete this scope's snapshots, even if close reports an invalidation failure.
`close()` preserves valid disk snapshots and releases subscriptions
and collections. Do not reuse a closed session. Refusal clears the failed exact visible result; hosts
must purge the entire scope when they learn of a grant revocation. Cross-tab invalidation is
not implemented.

Failed snapshot removal sets `persistenceError` and makes `awaitSync()` and `close()` reject.
The identity stays blocked from historical restore in this session. A collection restart retries
its removal. `purge()` can retry cleanup for the whole scope after close rejects, and rejects if
that purge fails. A new session cannot know that deletion failed in a prior session. If durable
invalidation fails, stop rendering that scope and do not reopen its store until deletion or scope
purge succeeds. If storage is unavailable, use a fresh memory-only store after establishing the
current authenticated scope. Never treat a failed deletion as durable revocation.

## Storage drivers

Memory storage is the default. Reuse a memory driver instance to restore within one process.
The injected `SyncPersistence` interface has asynchronous `read(scope, key)`,
`write(scope, key, snapshot)`, `remove(scope, key)` and `purge(scope)` methods. Snapshots are
encoded Convex results, not ordinary JSON documents. Each write replaces one whole snapshot
atomically, including all page metadata. Drivers must preserve operation order per instance.
A completed durable write must survive reopening. Purge must affect only its scope.
Run `await checkPersistence(disposableDriver)` from `cvx-kit/sync` against each new driver.
It checks round trips, replacement, removal and scope isolation. Also test restart durability
and interrupted-write behavior on the target platform.

```ts
import { createNodeSQLitePersistence } from 'cvx-kit/sync/node'
const persistence = createNodeSQLitePersistence('/path/to/cache.sqlite')
const sync = createSync({ client, scope, persistence })
// Read collections, then release the session before closing its database.
await sync.close()
await persistence.close()
```

The Node driver uses `node:sqlite`. Browser OPFS, Expo, encryption and locked-store behavior
are unverified. No storage fallback opens an unencrypted database. This phase does not include
write replay, React hooks, filter reuse, eviction, TTL, budgets, or reference counting.
An optional typed `manifest` maps function names to `{ fingerprint: string }`; fingerprints
separate cache identities but do not enable cross-filter coverage.
