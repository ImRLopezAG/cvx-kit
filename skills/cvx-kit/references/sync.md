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
const detail = sync.one(api.projects.byId, { id })
const active = sync.list(api.projects.list, { status: 'active' })
const first = sync.paginated(api.projects.page, { status: 'active' }, { pageSize: 25 })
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

`sync.one(ref, args, options?)` yields a single-result collection. A live `null` produces zero
rows. `sync.list(ref, args, options?)` yields a list collection. Their options are
`{ version?, order?, getKey? }`. `sync.paginated(ref, args, options?)` yields a single-result
collection containing the whole pagination result. Its options are
`{ pageSize?, cursor?, version?, order? }`; defaults are 25 rows and a `null` cursor.
`sync.grid(ref, args, options?)` provides a live viewport with options
`{ pageSize?, version?, order?, getKey? }`, described below.
Arguments may be omitted or `{}` when the reference has no required arguments. Supply `{}`
before options on those calls. Page and grid arguments never include `paginationOpts`.
The API has no curried factories or `page` alias.

Identity includes the reference name, canonical args, version, order and, for exact pages,
pageSize and cursor. A grid head includes pageSize and always begins at query start.
A fresh `getKey` closure does not create a new source. The first caller's `getKey` stands for
that collection or grid family for the life of the session, including after cleanup or disposal.
Later callers' key functions are ignored. If a new key policy would change row keys, choose a
new `version`. For projections without `_id`, lists and grids require `getKey`.
Singletons use a query-scoped slot unless supplied a custom key.

The exact pagination result retains row order, continuation, exhaustion and split metadata
together. Only use continuations for the same query and arguments. Treat every cursor as opaque.
An empty continuation can be terminal. Inspect `isDone` before asking for another page.

`utils.getState()` distinguishes `loading`, `historical`, `live`, `error` and `closed`.
`empty` is undefined before an answer, and otherwise describes whether that result has rows.
An empty partial page does not establish an exhausted dataset. A restored empty result is
historical and known empty only for its saved result range. For a grid, an empty head with
`isDone: false` can still have rows ahead. A slower restore cannot replace a server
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

## Infinite grid

```ts
const view = sync.grid(api.projects.page, { status: 'active' }, { pageSize: 25 })
await view.preload() // historical rows can paint before the server answers
await view.awaitSync() // current authoritative frame and queued storage work
const frame = view.getFrame()
// Observe view.collection with any TanStack DB renderer. Each row is a whole frame.
view.setAnchor(frame?.page[0]?._id)
await view.nextPage() // false when the displayed response establishes exhaustion
await view.previousPage() // false at query start
await view.dispose() // release this viewport; other viewports continue
```

Grid arguments follow the reference. For projections without `_id`, pass
`{ getKey: row => row.stableKey }` in the third argument. The inferred row and argument types
come from the Convex function reference. `GridView<Row>` and `GridFrame<Row>` are exported types.
Canonical arguments share one adaptive head within a session. Each viewport owns its deep live
range. Exact `sync.paginated()` reads and grid heads have separate live subscriptions when both are mounted.
They share the persisted exact first page. A grid can restore that page if it has no adaptive head
snapshot. Partial split snapshots and native-search snapshots are ineligible for grid restore.
Historical grid rows do not establish current authorisation.

The adaptive head follows query start and has a separate storage identity because splitting can
shorten its range. A shortened head never overwrites the exact first-page identity. Deeper ranges,
repair candidates and cursor bookmarks are memory-only. Heads stay available until session close;
eviction across inactive filters is not implemented. Session source and family registries live
until close. Inactive valid shared head watches also live until close, including after the final
viewport is disposed. Terminal failure retires all watches in that family.

Each frame contains ordered `page` rows, `startCursor`, `continueCursor`, `isDone`, split metadata,
`revision` and `navigationId`. Observe the frame as one value, so rows and navigation boundaries
change together. Use row keys and `setAnchor(key)` to retain a visible row. The renderer owns pixel
offsets and scroll positioning. This package does not implement a virtualizer or React hook.

The last complete frame remains visible during navigation and split repair. Both `SplitRecommended`
and `SplitRequired` trigger sequential child reads. A private range selects the complete child
containing the chosen anchor, defaulting to its previous first row. If the anchor was deleted, it
uses the first surviving child it found. Shared heads choose a complete child at query start, including an empty child. An empty head
still watches the prefix; Forward starts at its upper boundary to reach later rows.
Backward acquisition chooses the rightmost child first and drains the earlier children on later
Back calls. Back bounds its request at the start of the screen just seen; Forward starts at the
displayed upper boundary. A handoff retries if its origin changes while loading. A newer navigation
supersedes an older pending operation, whose promise rejects. Each released watch is marked
inactive before transport unsubscribe. Late success and error callbacks are ignored before row,
family-error or persistence side effects. Recovery also checks the family generation.
All four asynchronous view operations follow this lifecycle contract. Historical data does not
establish current authorisation.

| Operation | Healthy family | Terminal family failure | Disposed view or closed session |
| --- | --- | --- | --- |
| `preload()` | Resolves when the collection can paint, including historical data | Pending and later calls reject with the family error | Pending and later calls reject with `Grid has been disposed` |
| `awaitSync()` | Waits for current server readiness and queued persistence | Rejects after queued invalidation work; storage failure can reject too | Pending and later calls reject with `Grid has been disposed` |
| `nextPage()` / `previousPage()` | Wait for readiness and complete handoff; return whether navigation occurred | Pending and later calls reject | Pending and later calls reject with `Grid has been disposed` |

Disposal takes precedence for later calls. A preload that already resolved from historical data
cannot be retroactively rejected; observe state for a later refusal. Disposing a viewport cancels
its waits and private ranges. The shared head can keep repairing until session close or family
failure, including when no viewport remains.

There are at most 32 recent and 32 sparse cursor bookmarks per viewport. Forgotten interior cuts
are rediscovered by bounded reads. Tokens are never compared for order or equality. Boundary
objects track request lineage, frame revisions detect moving origins, and row keys establish
whether a bounded top range can rejoin the shared head. A temporary bounded top watch remains
when the shared head has different rows. A complete empty root child is published and persisted as an empty bounded head, rather than
reacquiring a larger root range that might require the same split again. Rows and boundaries
still publish together, and the head always starts at query start.
Repair yields to the event loop after each batch of 64 split responses. The work counters belong
to the mounted range, not an individual search object, and reset only when a complete frame is
published. A single acquisition supports at most 4096 split responses; exceeding this explicit
work limit fails the family with `Grid repair exceeds the supported limit of 4096 split responses`
and retires its watches. With page size 1 and read budget 6, inserting 4,100 rows before one
anchor can exceed this limit even when the anchor survives and every split progresses. This is
a supported repair capacity, not proof that the endpoint is broken.
A missing split boundary also fails the family. Opaque tokens are not compared to infer progress.
Page row counts can grow within a range; `pageSize` is a
request target, not a hard memory limit. Configure the kit read budget on the endpoint to limit
individual responses. Split hints may contain partial rows; those are not published as replacement
frames. A terminal response can be empty, and relation terminal continuations can be `""`.

A structured `CursorError` anywhere in a grid family retires its watches and bookmarks, clears the
old visible frames, and increments `navigationId`. All its views restart from a fresh query head.
`restarted` remains true. Await `view.awaitSync()` before navigating again; an operation interrupted
by recovery can reject. This is a new navigation chain, not a continuation of the old deep range.
Only one cursor restart is attempted per family; a second cursor error fails it. Recovered head
rows are saved only under first-page and adaptive-head identities, never a deep-page identity.
The endpoint must transport cursor errors using the structured contract described above.

An endpoint refusal terminally fails the grid family, clears its views, retires every family
watch and attempts to invalidate both saved head identities. No later head callback can recreate
a deleted snapshot in that failed family. Storage errors appear in `view.getState().persistenceError`; failed removals make
`awaitSync()` and session `close()` reject and block restoration for those identities. The same host
recovery rules above apply when durable invalidation fails. `preload()` alone does not establish
current authorisation or durable persistence.

Grids require an endpoint that honours `(cursor, endCursor]` and supplies usable split boundaries.
Kit native-search results identify themselves with `paginationMode: 'native-search'`; grids reject
them on their first response, before publishing any rows. Function references do not generally
carry a bounded-range capability type, so this check is at runtime. Other endpoints must implement
the browse contract themselves. A custom endpoint that omits the search marker and ignores
`endCursor` is outside the supported contract; the client cannot generally detect that violation.
There is no search emulation or token-order inference. For grids, a custom `getKey` must return
unique, stable keys. Duplicate custom keys are an unchecked caller contract violation.
The guarantee covers adjacent navigation with stable row keys and sort keys. Arbitrary ordinal
jumps, rows moving between sort positions, numeric windows and filter coverage reuse are excluded.
Live WebSocket delivery and real browser scroll positioning still need integration verification.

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
