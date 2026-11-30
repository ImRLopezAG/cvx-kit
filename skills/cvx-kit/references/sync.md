# Sync (experimental)

Screens read one local TanStack DB collection first. Convex is the source of truth and the
sync engine. Manifest-described `tableMutation` calls automatically update those collections,
save an ordered offline outbox on the device, and replay through Convex when connected.
Convex subscriptions and explicit refreshes supply authoritative rows; server rejection rolls back
only that write. Saved rows are historical and never establish current authorisation.

`cvx-kit/sync` provides local-first reads, automatic optimistic writes and an optional persistent
queue. Install the optional `@tanstack/db` and `@tanstack/convex-db-collection` peers at
`1.0.0-rc.1.5` or a compatible version. Use a persistent platform driver for reload survival;
`createMemoryPersistence()` and `persist:false` keep queues in memory and report `durable:false`.
The core imports no React or platform storage. Existing server entries do not load sync.

The engine is most useful for saved reads on a slow/offline warm start, reusing compatible
saved filters, or optimistic writes that fit a secured server definition. It is not a general
speed upgrade: Accord's 30-load browser trial found warm first rows 16–22% sooner at 100 ms
round-trip delay, no clear cold-load improvement, and the same 48 ms revisit time with its existing
hooks. Its main bundle grew 56,360 bytes. At no artificial delay the server beat the saved copy
in most runs; machine load also made tail timings noisy. Keep existing hooks when they already
meet the screen's needs. An offline-capable route must mount the local reader without first
awaiting a network loader; persistence cannot unblock a route that never mounts it.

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
const release = active.utils.retain() // imperative ownership; observers retain automatically
await active.preload()
const rows = active.toArray
const state = active.utils.getState()
await active.utils.awaitSync()
release() // start the idle grace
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
`{ version?, order?, getKey?, persist? }`. `sync.paginated(ref, args, options?)` yields a single-result
collection containing a `SyncPageFrame<Row>`: an exact pagination result or a derived historical
frame without continuation or exhaustion metadata. Its options are
`{ pageSize?, cursor?, version?, order?, persist? }`; defaults are 25 rows and a `null` cursor.
`sync.grid(ref, args, options?)` provides a live viewport with options
`{ pageSize?, version?, order?, getKey?, persist? }`, described below.
Arguments may be omitted or `{}` when the reference has no required arguments. Supply `{}`
before options on those calls. Page and grid arguments never include `paginationOpts`.
The API has no curried factories or `page` alias.

Identity includes the reference name, canonical args, version, order and, for exact pages,
pageSize and cursor. Disk eligibility (`persist`) also separates sources, so a memory-only
caller never inherits a disk-eligible source. A grid head includes pageSize and always begins at query start.
A fresh `getKey` closure does not create a new source. The first caller's `getKey` stands for
that collection or grid family until idle eviction, including collection cleanup or viewport disposal
during the grace period.
Later callers' key functions are ignored. If a new key policy would change row keys, choose a
new `version`. For projections without `_id`, lists and grids require `getKey`.
Singletons use a query-scoped slot unless supplied a custom key.

The exact pagination result retains row order, continuation, exhaustion and split metadata
together. Only use continuations for the same query and arguments. Treat every cursor as opaque.
An empty continuation can be terminal. Inspect `isDone` before asking for another page.

`utils.getState()` distinguishes `loading`, `historical`, `live`, `stale`, `error` and `closed`.
`live` means a server answer received on the connected subscription. With a client exposing
`connectionState` and `subscribeToConnectionState` (both real Convex clients do), disconnect changes
server-backed rows to `stale` without clearing them. Reconnection alone keeps them stale until another
authoritative delivery/refresh; historical rows stay historical. Custom transports omitting those
methods are treated as connected. A stale result is not proof of current authorization.

| Read event | State | Visible rows |
| --- | --- | --- |
| Before any usable result | loading | None |
| Exact restore or derived preview | historical | Saved rows, optional coverage marker |
| Connected authoritative answer | live | Current answer plus any pending optimistic layers |
| Disconnect after server answer, or server answer while disconnected | stale | Last answer plus pending optimistic layers |
| Reconnect without a new answer | stale | Same rows |
| Refusal/terminal read failure | error | None |
| Stop/close | closed | None |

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
before constructing the next one. `await sync.purge()` immediately closes this session's sources
and publishes a scope invalidation, then attempts durable deletion even if close failed.
`close()` releases subscriptions and collections, drains accepted writes and preserves valid
snapshots. Do not reuse a closed session. A refused query clears every local read shape of the same caller query. Purge the
whole scope when the host learns of a grant revocation.

One session durability ledger tracks queued writes, immediate markers, removals, grant
acknowledgements, both marker loaders and purge. Subscription disposal is separate from this
barrier: a repeated `close()` consults current work rather than reusing an earlier success or failure.
A failed identity stays blocked while deletion is pending. Storage errors do not make historical
rows authorised. `persistenceError` is derived from the same ledger for the query and scope gates;
a successful operation replaces its older error, and successful explicit recovery acknowledges
prior completed storage failures. A skipped/fenced write cannot clear an error or prove a save.

| Operation              | Waits for                                                                                                                                                                                                     | Rejects when                                                                                                    | Caller action after rejection                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `close()`              | Stops subscriptions, releases collections, then waits for all outstanding session durable work, including a concurrently started purge and both marker loaders                                                | A remaining durable operation or subscription cleanup failed; admission/restore diagnostics alone do not reject | Keep this session closed. Recover storage and call `retryInvalidations()` or `purge()`, then call `close()` again                                                  |
| `purge()`              | Stops subscriptions immediately, records the scope marker immediately, drains accepted queued work, deletes the scope and acknowledges its covered markers                                                    | Its marker, deletion or acknowledgement fails                                                                   | Quarantine persisted rows for this scope. Recover storage, then retry `purge()` or call `retryInvalidations()`                                                     |
| `awaitSync()`          | Current authoritative readiness, then the query's outstanding writes, removals and grant acknowledgements plus scope recovery/loading jobs; applies to memory-only reads and restarted cursors too            | The query fails/stops, its subscription changes, or matching durable work/scope loading failed                  | Reacquire a terminal query; for storage failures recover storage and retry invalidations. Live rows may already be visible while durability is pending             |
| `retryInvalidations()` | Earlier queued work, a fresh retention recovery and fence load, pending refusal/concrete/scope cleanup, current grant acknowledgements, outbox reload and online ordered replay; concurrent retries serialize | Any attempted recovery operation fails                                                                          | Fix storage and retry explicitly. It does not reopen closed subscriptions, clear authorisation denial, replay failed snapshot payloads or replay preview discovery |

A successful purge supersedes earlier completed storage failures, so a previously rejected close
can succeed afterward. A successful retry acknowledges earlier completed cache failures as well
as completing pending invalidations; this does **not** mean a failed payload write was replayed.
Another authoritative response can save the current result. A newer failure is retained separately;
a successful cache write cannot erase a newer refusal/removal failure. Oversized admission remains
a diagnostic with live data usable, as described under retention below.

A refusal identity is **scope + function name + canonical caller args without paginationOpts**.
It excludes page size, cursor, version, order, resource kind, persistence mode, custom row-key
functions and manifest fingerprint. Those select a cache representation, not an access decision.
A local refusal or received peer invalidation synchronously retires all matching sources and grid
families, clears mounted rows, and fences cached families, delayed restores, discovery, repair
publication and queued writes. A memory-only declaration participates in refusal handling too.
Reacquire through `sync` to start a fresh authoritative subscription; retired handles stay retired.
A successful authoritative answer in any shape clears that session's fence. No historical answer,
retry or completed deletion clears it. Close releases the session registry; purge closes the session
and removes all covered durable markers. Different functions or caller args cannot be inferred to
share an access policy; the host must purge the scope for a wider revocation.

Authorization refusals are errors with `code` equal to `FORBIDDEN`, `UNAUTHORIZED`, `access-denied`
or `authorization-refused` (including nested Convex error `data`), or messages containing the phrase
`Access refused` or exactly `denied`, preserving the existing fixture convention. Prefer a structured
code in application endpoints. Cursor errors (`code: "invalid-cursor"`, including nested `data`)
and ordinary transport/handler errors do not set the refusal fence. They still fail the affected read
and invalidate its exact snapshot. Cursor recovery retains its existing restart behavior.

Refusal and purge record markers immediately, ahead of the payload queue. A refusal tombstone
covers every storage key with its refusal identity and survives completed deletion and session close.
It prevents a later offline session from deriving the refused query from a surviving broader snapshot.
Snapshot keys contain the function and canonical args; deletion scans entry keys, bounded by the
admitted entries in that scope, without reading snapshot payloads or adding an index. The durable
marker is recorded before this scan and held while preceding writes drain. Drivers atomically check
markers at admission/commit, including writes invoked before marking. Snapshot deletion and retry
acknowledge concrete cleanup markers, but retain refusal tombstones until an authoritative grant or
scope purge. Session recovery loads refusal tombstones before using saved data; purge takes priority.
If initial marker loading fails, restores and derived previews remain blocked. Valid authoritative
server answers can still paint: the server supplies current authorisation for that query. They do
not make unknown saved data eligible. Storage errors stay observable, and persistence remains
blocked until `retryInvalidations()` successfully reloads markers and completes pending cleanup.
A fresh server grant is preserved across that reload; later refusal revokes it normally.

The persistence contract includes marker-generation receipts and conditional acknowledgement. Drivers use the exported
`snapshotRefusalIdentity(storageKey)` helper to find a snapshot's covering tombstone. They must hide
covered bytes even on raw `read` and reject covered writes regardless of retention policy. Conformance
checks all four resource kinds, alternate pagination/cache keys, tombstone retention after removal and
admission after acknowledgement. Tombstones are security metadata outside the payload budget; they
can grow with distinct refused queries until grants or scope purge acknowledge them. Session
refusal epochs, granted identities and retired-family callbacks also grow until session close;
payload budgets do not bound this bookkeeping.

Drivers must settle every call, rejecting on their own host-controlled timeout when storage cannot
complete. The core adds no timeout or cancellation protocol. A never-settling call can keep queued
writes, readiness, close, purge or recovery pending indefinitely; retry does not cancel an earlier
invocation. A replacement load can recover future calls while a callback attached to the original
hung load still waits. Drivers must preserve ordered effects, especially mark/unmark, and atomic
payload/admission/metadata changes. A timeout must not let a late effect overtake a later marker.
Resolved marker writes must satisfy the driver's promised durability, grouped marker writes must
be atomic, and snapshot deletion must retain refusal tombstones until acknowledged. The host owns
auth scope changes, driver deadlines and quarantine after unrecorded invalidation.

`checkPersistence` is sequential conformance on a disposable driver. Its failure controls check
rejection propagation and atomic effects; it cannot impose a deadline on a never-settling driver
or prove power-loss durability. It checks generation ownership and monotonic-clock behavior; target-platform tests must also exercise concurrent instances. Drivers claiming internal deadlines
must additionally pass held/never-settling operation tests: rejection must occur within their
configured bound and releasing the operation later must not commit its effects. The browser
conformance tests exercise all nine operations and the session ledger after a marker timeout.

If a marker cannot be recorded, the next session cannot know about that failed invalidation. Stop
rendering the scope and do not reopen its persisted rows until deletion or purge succeeds. Use a fresh
memory-only store with the current authenticated scope if durable storage stays unavailable. Never
treat failed marker recording or deletion as durable revocation. Failures remain observable through
`persistenceError` and awaitable lifecycle operations; retry explicitly once storage is available.

## Automatic optimistic writes and the offline outbox

```ts
// Server: add this same boundary to defineSchema and defineRelations.
const receipts = syncReceipts() // from cvx-kit/querying; table is named syncReceipts
export const rename = tableMutation({
	schema,
	relations,
	table: 'projects',
	operation: 'patch',
	fields: { name: k.string() },
	receipts: 'syncReceipts',
	lifetimeMs: 86400000,
	context: async (host, args) => {
		// Authorize EVERY invocation, including receipt hits. Supply your managed writer
		// and a trusted deployment/viewer/tenant/grants scope; never trust args for scope.
		return { db: await authorizedWriter(host, args), scope: await trustedScope(host) }
	},
})
// Client: generated manifest enables prediction and replay eligibility.
await sync.mutation(api.projects.rename, { id, name: 'New name' })
```

`tableMutation(definition)` owns native public mutation registration and execution. It requires
an exact registry/schema binding and a non-variant table. `operation` is `insert`, `patch` or
hard `remove`; this is not the audited CRUD factory's soft archive. `fields` are native `k`
validators matching storage. Portable top-level checks are supported: `min`, `max`, `gt`, `lt`,
`length`, `regex`, `int`, `safe` and `finite` (including the `k.int()` root). For example,
`k.string().max(120).regex(/^[a-z/]+$/)` is valid. The server runs the `k` checks and the client
runs the fingerprinted manifest description before creating a proposal or queue entry. String
bounds count Unicode code points, array bounds count elements, and int64 bounds remain bigint.
Optional/nullable wrappers and descriptions are allowed. Nested checks, format helpers,
`multipleOf`, callback `refine`/`check`, normalisers (`trim`/`lower`/`upper`/`overwrite`), defaults,
transforms, pipes and catches are not represented in this version's portable check grammar;
the definition error names the table, field and unsupported operation. Native validator JSON
alone omits those semantics; arbitrary callbacks cannot be shipped in a generated manifest.
Use the validation-only `before` hook for server-only business checks, or an existing secured
mutation with the callback optimistic path. Those checks may reject an optimistic proposal.

`idArg` defaults to `id`;
reserved, storage-field or ambiguous names reject. Fixed `constraints` restrict target rows and
stamp inserts/patches. `server` declares field fillers receiving only the trusted scope; these fields
are unpredictable on the client. Predictable/server/constraint overlaps, unknown fields, custom
handlers and undeclared definition keys reject. The optional `before(args)` hook validates a cloned
read-only declared field object and may reject; it gets no writer or replacement result. Hosts must
not add hidden external side effects in hooks/adapters, and must change `version`/`policyVersion`
when callback semantics change. The adapter enforces row policy and authorizes even receipt hits.

The kit receipt boundary has a `by_scope_key` index on `[scope,key]`. The owned native transaction
first checks the client's expected definition fingerprint, then authorizes, checks that receipt, applies the declared table effect and records the wire id/null result
atomically. Repeated matching keys return the original result; different args or fingerprints
conflict. Keys bind their issued timestamp (`issuedAt:uuid`); expired keys reject even after receipt
cleanup and cannot acquire a fresh lifetime. The server clock is authoritative; badly skewed client timestamps may reject as invalid or expired.
Receipt cleanup is host-owned and must retain receipts
through the replay lifetime. A queued write older than that lifetime fails visibly instead of
executing again. Receipt keys and scope never grant authority; the host adapter derives scope.
Every owned call, online or replayed, sends `_sync.fingerprint` from the trusted manifest.
A missing or mismatched fingerprint rejects with `SYNC_WRITE_DEFINITION` before authorization
hooks, receipt lookup or execution. Clients without a trusted manifest cannot call an owned
constructor safely; supply its generated manifest. A stale deployment becomes a terminal failed
write with original args, never an execution of a different declaration at the same path.
The manifest records only constructor-owned endpoints as writes, including validators, predictable
fields, table, operation and fingerprint. Arbitrary mutations are opaque.

Automatic patch/remove finds `_id` across all mounted one/list/exact-page sources of this session,
regardless of collection `getKey`. Fixed browse constraints and caller filters are evaluated together: non-matching rows leave, unknown
membership stays conservative. Patches keep their current position until the server answers, including
index-field changes. Automatic inserts enter only matching browse ranges with a decidable loaded
index position; opaque sources, derived pages, split-required ranges, missing order/filter fields
and undecidable boundaries get no insert. At index ties the root/exhaustion bounds must contain
the position; server order remains authoritative. Grids wait for their subscriptions because editing
an adaptive frame could break navigation and anchors.

A page item is `SyncReadRow<R> = R | SyncPendingRow<R>`. Pending rows have `_sync.pending`, a local
string `_id`, predictable projected fields and no invented `_creationTime`; other projected fields
may be absent. Use `collection.utils.getRowKey(row)` for a stable renderer key across local-to-real
id confirmation. The alias lasts this session. Pages retain their last server continuation metadata;
pending rows never authorize navigation, satisfy `awaitSync`, or become server snapshots.

The optional synchronous `optimistic(edit)` callback runs AFTER automatic prediction and can add
presentation effects. Its insert/patch/remove editor targets ready one/list/page collections from
this session, follows their keys, and rejects async effects, foreign sources, retained editors and
grids before save/send. Callback closures are session-only: restart reconstructs automatic effects
from the manifest, not arbitrary callback effects. Opaque writes have no automatic effect or offline
queue; offline calls reject immediately. Online opaque calls retain the independent overlapping
transaction behavior: proposals rebase in call order, one rollback removes only its own proposal,
and each promise reflects its own execution/refresh outcome. Constructor-owned writes use the
ordered queue: sends wait for the earlier wire result or durable failure, then replay batches
confirmation against one shared refresh per touched source. Proposals stay visible until that
authoritative refresh accepts them; successful proposals retire together without a rollback flash.
All transaction journals belong to their session, even with shared storage identities.

The per-trusted-scope outbox is atomic across driver connections and independent of snapshot cache
budgets/eviction. Each entry is a separate indexed record with scope/sequence ordering and a small
metadata record for hold, sequence and incremental count/bytes. Claim, result-save and removal touch
one entry (plus direct dependents for id rewriting); they never rewrite the remaining queue.
An explicit outbox selection exposes only matching records to the atomic callback; omitted selection
enumerates the scope for startup/recovery/inspection/purge. This unpublished format replaces the
phase 7 prototype envelope; it does not migrate that prototype's queued writes. Snapshot format is unchanged.
An entry is `saving` until its append commits, then `queued`, `sending` or `confirming`.
`getWriteState()`/`subscribeWrites()` expose connectivity, durability, held state, pending entries,
failed entries with decoded `originalArgs`, and storage error. `writes.onFailed` receives original
args too. Defaults: 1,000 pending+failed entries, 4 MB accounted byte budget (including conservative
space reserved for dependency rewrites, result and bounded error metadata), exponential retry from
250 ms to 30 seconds. Bounds reject admission; failures remain until `dismissFailedWrite(id)` or
purge and consume capacity. Snapshots never contain optimistic rows. Drivers without atomic `outbox`
capability reject owned writes. Injected drivers declare `durability:'persistent'` only when committed
queue bytes survive reopening; absent declarations are conservatively memory-only.

Only a known insert's `sync:local:*` key may be used in a declared patch/remove id argument.
Pass a unique `clientKey` insert option and reuse it (type `SyncLocalId`); constructor ref types admit
it without pretending it is a Convex id. Nested references, references in other fields, missing
parents, insert dependencies, reused or malformed client keys reject at enqueue. Insert confirmation
atomically saves its wire result and rewrites dependent ids before refresh; the original args remain
available on rejection. Admission during a saved-result/confirmation interval rewrites immediately;
after removal, the same session retains the local-to-real alias. After reopening, an absent parent
with no durable result is an unknown dependency and rejects. A rejected insert rejects and records all its direct dependents without
sending them. Later independent writes continue.

Replay claims the scope's first entry with a 30-second connection lease, sends its immutable token,
saves the result before refreshing, and removes only after confirmation. Lost acknowledgements
retry the same receipt. Convex's real client owns network reconnection; custom transports use
`SyncRetryableWriteError` for ambiguous/retryable send failures. Other server errors (validation,
authorization, conflict, expiry) become durable observable failures. Changed manifest fingerprints
never reconstruct old proposals and fail visibly on replay. Multiple connections serialize claims;
receipts protect lease-expiry duplicate sends. An originating session that discovers a peer already
finished its saved entry recovers the result with the same receipt before settling its own proposal.
Terminal reconciliation errors retire the originating proposal, reject its promise and record its
original args even when the entry has already disappeared. Retryable errors retain the receipt key;
keep receipt retention through the declared replay lifetime. Replay happens only while a session is open, with
no service worker/native background sending, cross-device queue or CRDT conflict resolution.

| Event/operation                                  | Local state                                                                                         | Promise / action                                                                                                                          |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Offline append commits                           | Proposal visible; queued, saved locally when driver is persistent                                   | Mutation pending until replay and authoritative refresh                                                                                   |
| Server success, refresh pending/offline          | Proposal stays rebased; wire result retained durably                                                | Mutation remains pending until authoritative replacement; retryable refresh keeps the layer and retries the saved result with send backoff, on reconnect, flush, resume or restart; no second server effect                                                             |
| Success + refresh + queue removal                | Authoritative rows replace proposal without rollback flash                                          | Mutation resolves with its server result                                                                                                  |
| Server rejection                                 | Only that proposal and insert dependents roll back; durable failed list retains original args       | Mutation rejects; later independent queue entries continue                                                                                |
| Invalid editor, unsupported dependency or bounds | Proposal rolls back; nothing sent/saved                                                             | Fix input/capacity and call again                                                                                                         |
| Queue storage failure                            | Error in write state and session ledger; saved entry/receipt retained when already committed        | Fix storage, call `retryInvalidations()` and/or `flushWrites()`; never blindly send a fresh key after an ambiguous send                   |
| Refresh rejects after server success             | Source follows normal error rules; retained wire result prevents another effect                     | Terminal refresh failure may reject although the server committed; retryable failures retain the original layer and issue order, reject flush, and schedule confirmation again; inspect state rather than issuing a fresh write            |
| Query refusal / peer refusal                     | Refusal fence clears proposals and holds the entire scope queue synchronously and durably           | Host explicitly chooses `resumeWrites()` after trusted grant recovery or `purge()`; never reuse this scope for a different viewer         |
| `flushWrites()`                                  | Captures issued callers at entry; while online waits their send/refresh/removal, including peer lease reconciliation and later drain runs                            | Rejects storage/load or retryable transport failure (call again with the same receipts); offline or held resolves after local durability without implying server success                                     |
| `close()`                                        | Clears local proposals and stops replay; waits durable ledger calls, not an unresolved network call | Local mutation waits reject; saved entries survive for reopening the same trusted scope                                                   |
| `purge()`                                        | Closes session and deletes snapshots, pending and failed writes                                     | Waits durable deletion, rejects on storage failure; recover storage and retry purge; already transmitted server calls cannot be cancelled |

All storage calls must settle (drivers own deadlines); queue failures use the same session ledger
as snapshots and refusal markers. A new viewer must get a new trusted scope and a new session.
Encryption is host/device responsibility; queued args have the same disk eligibility as saved rows.
A memory-only session never promises reload survival. No exactly-once external side effects are
promised outside the constructor's single native database transaction.

## Consumer leases and retention

`createSync` accepts `idleMs` (default 15,000). TanStack collection subscribers hold one/list/exact
page sources automatically. Imperative readers call `const release = collection.utils.retain()`
before preload or other asynchronous work, and call `release()` when finished. The release is
idempotent. Do not use collection cleanup to release a shared reader. A bare API call keeps a
source warm for the idle grace; it does not establish indefinite ownership.

After the final lease or subscriber leaves, a source stays warm for the grace period. A returning
caller reuses the source and its watch. On expiry, its generation is retired, its watch and
collection are released, and its registry entry is removed. A later call creates a fresh collection
and restores from disk. Expired handles cannot acquire a lease; reacquire through `sync`.
Queued writes drain through the session queue. Idle cleanup cannot stop a replacement generation.
Each grid viewport holds a family lease from creation until `dispose()` completes. After the
last viewport disposes, the same grace governs the family and shared head. `sync.getStats()`
reports current `{ sources, grids }` registry sizes. Close cancels all idle timers and drains
pending cleanup and persistence work.

`persist: false` in any read's options disables both snapshot restore and writes for that source.
The session option `persist` defaults to true and supplies each call's default. Per-call settings
override it. Memory-only sources have separate identities and may use separate live watches.
Declaring a call memory-only does not erase earlier disk-eligible calls; purge earlier sensitive
snapshots when changing that policy. Deeper grid ranges always stay in memory.

`createSync({ retention, now })` configures a scope's working set. `now` defaults to `Date.now`.
Use the same policy and clock domain for sessions sharing a scope. All numeric settings are
nonnegative safe integers. A zero idle period releases on the next timer turn. Idle and repair-yield timers use
`unref()` when available, so they do not keep a Node process alive. Zero disk limits
disable admission; a zero TTL makes saved entries expire immediately on restore.

| Setting                   | Default | Meaning                                        |
| ------------------------- | ------- | ---------------------------------------------- |
| `retention.maxEntries`    | 128     | Saved identities per scope; a grid can use two |
| `retention.maxBytes`      | 16 MiB  | Sum of UTF-8 snapshot payload bytes            |
| `retention.maxEntryBytes` | 1 MiB   | Largest admitted snapshot payload              |
| `retention.ttlMs`         | 7 days  | Expiry since last successful save or restore   |

Restore atomically checks expiry and touches LRU metadata. Expired snapshots are absent and removed.
Before admission, drivers expire old entries, then evict least recently used entries until both
entry and byte budgets fit. Replacement, payload eviction and metadata changes commit together.
An oversized result remains usable live, but its old saved copy is removed. It sets
`persistenceError` to `Snapshot exceeds the retention budget` without throwing from `awaitSync()`.
Other storage failures can reject awaitable persistence operations. `preload()` does not prove a
write. These budgets exclude identity strings, metadata, SQLite pages, journals and filesystem
overhead; they bound logical payload, not physical file size. Raw driver writes without a policy
are maintenance operations outside these budgets.

Active sources and arrivals within the idle grace have no count cap. Their rows depend on endpoint
response budgets. Failed invalidation markers and error records remain until successful retry;
they are intentionally retained even when the data budget is full. Cursor bookmarks retain their
grid limits below. This phase does not measure heap reclamation or impose an active-screen cap.

## Invalidation channel

```ts
import { createMemoryInvalidationChannel } from 'cvx-kit/sync'
const channel = createMemoryInvalidationChannel()
const a = createSync({ client: clientA, scope, persistence, channel })
const b = createSync({ client: clientB, scope, persistence, channel })
```

An injected `SyncInvalidationChannel` supplies `publish(message)` and
`subscribe(receive): unsubscribe`. Messages contain `{ scope, identity, origin, kind }`. A null identity
invalidates the whole scope; `origin` is the opaque session identifier used to ignore echoes.
Delivery must preserve publication order per origin. Refusal and purge publish before waiting for storage.
Admission eviction publishes `kind: "evict"`; refusal/purge use `kind: "invalidate"`.
Authorisation invalidations retire affected sources, clear rows and fence queued writes with deletion. A scope message closes the receiving session. Other
scopes stay live. Reacquire an identity after its invalidation, or open a new trusted session after
scope purge. Eviction preserves live subscriptions, leases and rows. It clears obsolete historical frames and
fences pending restores and queued writes. The evicted snapshot stays unpersisted until a different
server result arrives; identical emissions do not re-admit it or churn the disk budget.

The in-process channel delivers synchronously. Hosts sharing a store must share a channel for
prompt invalidation; durable markers alone cannot synchronously clear another session's RAM.
Refusal messages contain the scoped refusal identity, including canonical caller args. Eviction
messages contain a storage key. The browser driver wires BroadcastChannel by default, with message
validation at transport and session boundaries. Marker generations and conditional acknowledgement
protect concurrent sessions; the storage-driver section defines this protocol and clock rollback.
Delivery is ordered per publisher, not globally across independent tabs.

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
repair candidates and cursor bookmarks are memory-only. Heads stay warm during the configured idle grace after the last viewport disposes.
Idle expiry retires the family, drops its registry entry and releases the head watch. Terminal failure retires all watches in that family.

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

| Operation                       | Healthy family                                                              | Terminal family failure                                                | Disposed view or closed session                              |
| ------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `preload()`                     | Resolves when the collection can paint, including historical data           | Pending and later calls reject with the family error                   | Pending and later calls reject with `Grid has been disposed` |
| `awaitSync()`                   | Waits for current server readiness and queued persistence                   | Rejects after queued invalidation work; storage failure can reject too | Pending and later calls reject with `Grid has been disposed` |
| `nextPage()` / `previousPage()` | Wait for readiness and complete handoff; return whether navigation occurred | Pending and later calls reject                                         | Pending and later calls reject with `Grid has been disposed` |

Disposal takes precedence for later calls. A preload that already resolved from historical data
cannot be retroactively rejected; observe state for a later refusal. Disposing a viewport cancels
its waits and private ranges. The shared head can keep repairing during idle grace, until
idle expiry, session close or family failure.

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
jumps, rows moving between sort positions, numeric windows and derived grid previews are excluded.
Live WebSocket delivery and real browser scroll positioning still need integration verification.

## Storage drivers and automatic selection

`createSync` still defaults to memory. Platform storage is opt-in, so server imports and clients
that need only memory do not load platform drivers. Reuse a memory instance to restore in one process.
For a durable store, use one platform-selected import:

```ts
import { createPersistence } from 'cvx-kit/sync/auto'
const persistence = await createPersistence({ name: 'my-app-sync', fallback: 'error' })
const sync = createSync({ client, scope, persistence })
// Later: release subscriptions before closing the database/channel.
await sync.close()
await persistence.close?.()
```

Package export conditions select `react-native`, `browser`, `node`, then `default`. There is no
runtime platform sniffing. Use a bundler that enables the matching condition. The browser branch
contains no Node or Expo imports, the React Native branch contains no IndexedDB or Node imports,
and the Node branch contains neither browser nor Expo code. The unknown-runtime branch rejects.
`createPersistence(options?)` is asynchronous on all platforms. Options are `{ name?, path?,
database?, fallback? }`. `path` applies to Node. A supplied `database` is mandatory, never a hint: native uses that
handle; browser, Node and default auto entries reject it as `unsupported` before fallback or
opening another store. Use the explicit `cvx-kit/sync/sqlite` adapter on another platform.
The result reports `backend` (`indexeddb`, `node-sqlite`, `expo-sqlite`, `sqlite` or `memory`).

`fallback` defaults to `'error'`: storage availability must not silently discard durable refusal
metadata. Explicit `'memory'` permits a fresh memory store only if platform selection/open fails;
inspect `backend` and `unavailable.reason`. A supplied host database always rejects on failure,
even with that fallback option, because the host may have keyed it. An opened store never switches
backend after quota, locked-store, marker or transaction failure. Runtime failures feed the session
ledger. If refusal marking fails, quarantine that scope until recovery/purge succeeds as above.
`PersistenceUnavailableError` is exported by the auto and browser entries. Its inspectable `reason`
is `unsupported`, `unavailable`, `blocked`, `versionchange`, `deleted`, `closed` or `quota`, with the
original error in `cause` where available. Optional Expo loading and Node SQLite loading occur
inside selection, so a missing optional runtime can be reported rather than opening another store.

| Platform / entry       | Store and integration                                | Automated evidence                                                                                                                                   | Remaining host verification                                                                                                                             |
| ---------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cvx-kit/sync`         | Memory, default                                      | Core conformance and fault probes                                                                                                                    | No cross-process durability                                                                                                                             |
| `cvx-kit/sync/node`    | `node:sqlite`, caller path, Node with SQLite support | File restart, conformance, SQL rollback, fault probes                                                                                                | Host filesystem/power-loss policy                                                                                                                       |
| `cvx-kit/sync/browser` | IndexedDB + default BroadcastChannel                 | Real headless Chromium: conformance, reload, two-tab refusal, quota abort, blocked open, deletion, unavailable API; Node IndexedDB shim fault probes | Firefox/WebKit, host private-mode policy and browser eviction behavior                                                                                  |
| `cvx-kit/sync/expo`    | Optional `expo-sqlite`, opened handle                | Conformance and fault probes over real Node SQLite through the exact Expo API surface; compiled against Expo SQLite 58.0.18 declarations             | Single-connection shim serializes transactions and does not prove real Expo connection contention or encryption; run the self-check on the actual phone |
| `cvx-kit/sync/sqlite`  | Minimal async host SQLite handle                     | Same SQL/transaction proof as Expo shim                                                                                                              | Host adapter exclusivity, encryption, deadlines and actual device                                                                                       |

IndexedDB is the browser backend: it supplies transactions without WASM, a worker or cross-origin
isolation. The measured minified auto browser bundle is about 10 kB with no WASM. For comparison,
the SQLite WASM 3.54.1-build1 distribution alone has an 879,084-byte WASM file, plus JS and OPFS
worker/proxy code. Package totals are not a runtime bundle comparison. IndexedDB is widely available;
BroadcastChannel requires a modern browser. If messaging is absent, opening rejects `unsupported`;
`createBrowserPersistence({ channel: hostChannel })` accepts a host channel instead. No silent
cross-tab degradation is used. Firefox and Safari support is a compatibility target, not proof
from the Chromium run or the Node shim.

`createBrowserPersistence({ name?, indexedDB?, channel?, openTimeoutMs?, operationTimeoutMs? })` opens IndexedDB schema 1.
The factory override is for host injection/testing. The open deadline defaults to 5 seconds; a
blocked open rejects and closes/aborts a late completion. Every transaction also has a configurable
`operationTimeoutMs` deadline, default 5 seconds: snapshot work normally takes milliseconds, while
5 seconds permits ordinary tab contention. The deadline includes waiting for another connection. It
rejects with reason `timeout` and aborts the transaction before any queued callback can mutate it.
If abort is no longer possible, the connection is quarantined: close and reopen it. A suspended JS
engine delays timers too; this is an event-loop deadline, not a wall-clock watchdog. Version changes and browser deletion
close that connection and make subsequent calls reject; close the sync session and reopen explicitly.
Quota failures abort the transaction, retaining its preceding payload, metadata and markers.
Read-only inspection does not rewrite the store. Private contexts may support ephemeral IndexedDB
or reject it; the driver reports the browser's outcome. A permission-denied API was injected in the
real-engine test; this does not prove every vendor's private-mode policy. Closing the last private
context can erase all data. Browser eviction can erase payloads and markers together. The host must
establish the authenticated scope afresh; cache presence never establishes authorisation.

The browser driver exposes `channel`; `createSync` uses it by default unless a host channel is
injected. `createBrowserInvalidationChannel(name?)` is also exported for explicit ownership. It
validates structured-clone input and `createSync` validates again before touching state: matching
scope (also inside the storage/refusal identity), primitive kind/origin/identity fields, bounded
strings and valid identity layout. Only `invalidate` and `evict` are accepted. Origin filtering
prevents self-delivery and received messages are never rebroadcast. Refusal, purge and eviction
have different semantics. Same-origin tab messages can conservatively deny data; they cannot grant
it. Durable markers, not messages, control disk restoration. A suspended tab cannot react before the
browser delivers its message, so hosts must also handle known auth changes directly.

Every marker write assigns a fresh opaque generation atomically and returns its receipt.
Each session remembers observed/created generations. `unmark(scope, identity, expectedGeneration)`
removes only that generation; a stale acknowledgement is a no-op and leaves the newer marker intact.
This prevents an older recovery or server grant from clearing another session's newer refusal.
Startup observation and generation loading are recoverable ledger work. An unconditional unmark is
for explicit driver maintenance only; session code always supplies an expectation. Refusal markers
remain outside payload budgets. Marker generations are concurrency tokens, not authentication.

Policy operations use a per-scope logical clock: `max(suppliedNow, persistedHighWater)`.
A backwards wall-clock adjustment never backdates a new save or LRU touch and cannot resurrect an
expired entry. TTL stops advancing until the wall clock catches up; it is not elapsed monotonic
real time across restarts. Purge retains this high-water metadata. Use one clock domain/policy for
a shared scope. LRU ties use the storage key for deterministic eviction. Raw maintenance writes
without a policy are outside this logical-clock contract.

The injected `SyncPersistence` interface has these asynchronous operations:

```ts
read(scope, key, policy?) // atomic TTL/LRU; covered refusal bytes are always hidden
write(scope, key, snapshot, policy?) // atomic payload/metadata/admission; { admitted, evicted }
entries(scope) // { key, bytes, usedAt }[]
remove(scope, key) // payload and metadata together
purge(scope) // payload and metadata; preserve markers and clock high-water
mark(scope, ...identities) // atomic { key, generation }[] receipt
pending(scope) // durable marker identities
markerVersions(scope) // atomic marker-generation snapshot
unmark(scope, identity, expectedGeneration?) // conditional acknowledgement; omit only for maintenance
```

Driver implementations must return marker receipts (the void return allowance supports fault
wrappers), preserve generations and perform conditional acknowledgement atomically. Conformance
checks stale acknowledgements, clock regression, payload/marker retention, admission budgets,
opaque bytes, rejection propagation and isolation. IDB and mobile store one transactional envelope
per scope; reads may clone/parse the scope's admitted payloads. Logical budgets do not bound this
serialization overhead. Node uses its existing row-oriented tables and migrates legacy marker rows.
Every driver call must settle, using the host's deadline/error policy; the core cannot cancel SQL or
browser operations. IndexedDB has bounded open and transaction operations, tested with a connection that never
releases its transaction until after rejection. The generic SQLite and Expo adapters add no
Promise-race timeout: their host must impose deadlines on every SQL and transaction call, abort
or quarantine timed-out work, and prevent late effects from overtaking markers. Node SQLite uses
synchronous calls with SQLite's default zero lock-wait timeout; it cannot cancel a stalled host
filesystem or JS thread. The host owns that environment.

For Expo, install the optional `expo-sqlite` peer and either let auto open the default database or
pass an opened `SQLiteDatabase` to `createExpoSQLitePersistence(database)`. The driver uses
`execAsync`, `getFirstAsync`, `runAsync`, and `withExclusiveTransactionAsync`; statements run on the
transaction callback's connection. Non-Expo apps use `createSQLitePersistence(handle)`: adapt those
four methods over op-sqlite or another SQLite library, preserving exclusive transactions. This is
smaller than maintaining a second package-specific driver. The host owns and closes injected handles.
The host also supplies the standard JS APIs used by sync (`crypto.randomUUID`, `TextEncoder` and
`performance`) if its React Native runtime needs polyfills.

For encryption, open and key the database in the host before passing it in. The library never
chooses a key, opens a plaintext replacement or closes an injected handle. A locked/unkeyed handle
rejects. Encryption itself has not been tested on a phone. There is no AsyncStorage row driver:
its row-size and encryption characteristics do not meet this contract.

In a development build on a phone or browser, with an opened driver:

```ts
import { checkPersistenceReport } from 'cvx-kit/sync'
console.log(await checkPersistenceReport(persistence, { timeoutMs: 5000 }))
```

The structured report contains `ok`, `status` (`passed`, `failed`, `timeout`), `elapsedMs` and an
optional error name/message. `cleanup` contains `status` (`pending`, `passed`, `failed`), the two
random disposable `scopes`, and per-step `failures` with scope, operation and message. Each marker
cleanup and each payload purge is attempted even when an earlier step rejects; original and
cleanup errors are both retained. It never cleans the host's application scopes. `pending` means
cleanup is unfinished, including a check that timed out before reaching cleanup. After recovering
or replacing a hung connection, remove markers and purge only those reported disposable scopes;
failed steps identify what could not be confirmed removed. Do not run this check on a production
connection with other in-flight work.
The deadline bounds the report, not a hung driver's effects; do not close/reuse a hung connection
on the assumption that the check cancelled it. `checkPersistence(driver)` remains the throwing,
unbounded conformance primitive. Neither self-check proves power-loss durability or encryption.

The kit supplies read collections and write replay; React observes the collections through its optional TanStack peer. A fingerprint-only manifest remains exact-args only.
Generated manifests can enable the bounded historical previews described below.

## React and authenticated session ownership

React screens use **`useLiveQuery` from `@tanstack/react-db`**, not `cvx-kit` or
`@tanstack/db`. Install `@tanstack/react-db@1.0.0-rc.1.5` alongside the matching DB
peers and React. The sync runtime has no React import; these are application dependencies.
`utils.subscribeState`/`utils.getState`, `grid.subscribeState`/`grid.getState`, and
`sync.subscribeWrites`/`sync.getWriteState` are external stores for `useSyncExternalStore`.
Their getters return the same object until its observable fields change. State notifications
follow collection publication: saved rows are never published with `loading`. Observe rows
through `useLiveQuery`; `getFrame()` is an imperative stable snapshot, not a separate row store.

This complete client example plugs an existing auth provider into Convex. `host` must come from
that provider's authenticated session (for example a WorkOS session), with viewer, tenant and grant
revision established by the server. `getToken` supplies a Convex-accepted JWT, not a user-supplied
viewer ID. The backend must still authorize every query/mutation with the same policy. Configure
the Convex JWT issuer/audience for that provider. This example expects existing typed
`projects.byId`, `projects.list`, `projects.page` and manifest-described `projects.rename` endpoints
with the shapes used above. `rename` accepts `{ id, name }`; page/list accept `{ status }`.
Generate the manifest from those server modules before building the client.

```tsx
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { ConvexProviderWithAuth, ConvexReactClient, useConvexAuth } from 'convex/react'
import { useLiveQuery } from '@tanstack/react-db'
import { createSync, type GridView } from 'cvx-kit/sync'
import { createPersistence } from 'cvx-kit/sync/auto'
import type { FunctionArgs, FunctionReturnType } from 'convex/server'
import { api } from './convex/_generated/api'
import { syncManifest } from './sync-manifest.generated'

type HostSession = {
  // Use server-issued session claims. Change grantsRevision whenever effective policy changes.
  deployment: string
  viewer: string
  tenant: string
  grantsRevision: string
  getToken(forceRefresh: boolean): Promise<string | null>
  logout(): Promise<void>
}
type Session = ReturnType<typeof createSync>
type ProjectId = FunctionArgs<typeof api.projects.byId>['id']
type View = GridView<FunctionReturnType<typeof api.projects.page>['page'][number]>
const client = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL)

export function App({ host, projectId }: { host: HostSession | null; projectId: ProjectId }) {
  function useHostAuth() {
    const fetchAccessToken = useCallback(
      ({ forceRefreshToken }: { forceRefreshToken: boolean }) =>
        host ? host.getToken(forceRefreshToken) : Promise.resolve(null),
      [host],
    )
    return { isLoading: false, isAuthenticated: host !== null, fetchAccessToken }
  }
  const scope = host && JSON.stringify([
    host.deployment, host.viewer, host.tenant, host.grantsRevision,
  ])
  return (
    <ConvexProviderWithAuth client={client} useAuth={useHostAuth}>
      {host && scope
        ? <SessionRoot key={scope} host={host} scope={scope} projectId={projectId} />
        : <p>Sign in with the host auth provider.</p>}
    </ConvexProviderWithAuth>
  )
}

function SessionRoot({ host, scope, projectId }: {
  host: HostSession; scope: string; projectId: ProjectId
}) {
  const { isAuthenticated } = useConvexAuth()
  const [sync, setSync] = useState<Session | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!isAuthenticated) return
    let cancelled = false
    let release: (() => Promise<void>) | undefined
    setSync(null)
    void createPersistence({ name: 'my-app-sync' }).then(async (persistence) => {
      const opened = createSync({ client, scope, persistence, manifest: syncManifest })
      release = async () => { try { await opened.close() } finally { await persistence.close?.() } }
      if (cancelled) await release()
      else setSync(opened)
    }).catch((cause) => setError(String(cause)))
    return () => { cancelled = true; void release?.().catch(console.error) }
  }, [scope, isAuthenticated])
  async function logout() {
    setLeaving(true) // hide old rows before awaiting storage or auth
    try {
      await sync?.purge() // clears this viewer's snapshots, queue and failed writes
      await host.logout()
    } catch (cause) {
      setError(`Saved-data cleanup failed: ${String(cause)}. Recover storage and retry logout.`)
      // Keep the old session hidden. Never reopen its persisted rows after an unrecorded purge.
    }
  }
  if (leaving) return <div>{error ?? 'Signing out…'}<button onClick={() => void logout()}>Retry logout</button></div>
  if (!sync) return <p>{error ?? 'Opening local storage…'}</p>
  return <><button onClick={() => void logout()}>Sign out</button><Reads sync={sync} projectId={projectId} /></>
}

function Reads({ sync, projectId }: { sync: Session; projectId: ProjectId }) {
  const detail = sync.one(api.projects.byId, { id: projectId })
  const list = sync.list(api.projects.list, { status: 'active' })
  const page = sync.paginated(api.projects.page, { status: 'active' }, { pageSize: 25 })
  const { data: project } = useLiveQuery(detail)
  const { data: projects } = useLiveQuery(list)
  const { data: first } = useLiveQuery(page)
  const state = useSyncExternalStore(list.utils.subscribeState, list.utils.getState)
  const writes = useSyncExternalStore(sync.subscribeWrites, sync.getWriteState)
  const [error, setError] = useState<string>()
  return <>
    <p>{state.status === 'historical' ? 'Showing saved results' : state.status}</p>
    <p>{writes.online ? 'Online' : 'Offline'} · {writes.pendingCount} pending · {writes.failed.length} failed</p>
    <h2>{project?.name ?? 'No project yet'}</h2>
    <ul>{projects.map(row => <li key={list.utils.getRowKey(row)}>{row.name}</li>)}</ul>
    <p>First page: {first?.page.length ?? 0} rows {first?.derived ? `(${first.coverage} saved preview)` : ''}</p>
    <button onClick={() => {
      void sync.mutation(api.projects.rename, { id: projectId, name: 'Renamed' })
        .catch(cause => setError(String(cause)))
    }}>Rename</button>
    {error && <p role="alert">{error}</p>}
    <Grid sync={sync} />
  </>
}

function Grid({ sync }: { sync: Session }) {
  // Viewports own private navigation. Create/dispose in an effect, including Strict Mode restarts.
  const [view, setView] = useState<View | null>(null)
  useEffect(() => {
    const opened = sync.grid(api.projects.page, { status: 'active' }, { pageSize: 25 })
    setView(opened)
    return () => { void opened.dispose() }
  }, [sync])
  return view ? <GridRows view={view} /> : null
}
function GridRows({ view }: { view: View }) {
  const { data: frame } = useLiveQuery(view.collection)
  const state = useSyncExternalStore(view.subscribeState, view.getState)
  const [error, setError] = useState<string>()
  return <section>
    <p>Grid: {state.status} · {frame?.page.length ?? 0} rows</p>
    <button onClick={() => void view.previousPage().catch(cause => setError(String(cause)))}>Previous</button>
    <button onClick={() => void view.nextPage().catch(cause => setError(String(cause)))}>Next</button>
    {error && <p role="alert">{error}</p>}
  </section>
}
```

For SSR, render an authenticated loading shell and mount this browser session boundary on the
client; do not share a session between requests. If the auth provider reports revocation or changes
viewer/tenant/grants, hide the prior boundary immediately and purge the old session before reusing
its storage scope. A scope string partitions saved data; it never grants server access. The current
server constructors still require an explicit secured reader/writer adapter; they do not automatically
reuse `createAuthFunctions` roles, triggers, audit or domain command policies.

## Server-owned browse definitions

`browseQuery` and `registerQueryReader` are server exports from `cvx-kit/querying`.
`browseQuery({ schema, relations, table, contract, index, order?, constraints?, args?, context,
version?, policyVersion?, cursor?, budgets?, maxPageSize? })` registers a public kit-paginated query. The table
must belong to the registry. Its full public DTO is the fixed projection; this first version
requires every public field to be scalar. The shared scalar contract is defined once with
`defineFilterContract` from `cvx-kit/filters`. Client args are the residual native validators in
`args`, optional `filters`, and `paginationOpts`. Sync supplies the pagination options.

`maxPageSize` defaults to **100** and accepts an integer from **1 to 1000**. A request above
that endpoint's cap rejects with a message naming `browseQuery maxPageSize` and the configured
value. The 1000 ceiling bounds requested result allocation/payload; managed read/byte budgets
still apply and may split a smaller range. Set a smaller cap for large DTOs. For a 190-row list,
`maxPageSize: 250` and client `pageSize: 200` can yield an exhausted saved page; requesting only
100 rows cannot establish exhaustion. Increasing this option changes admission, not projection
semantics, so it does not change the manifest fingerprint. The general query engine keeps a default
100 cap and accepts the same ceiling through its server `maxPageSize` option.

### Definition rules and diagnostics

Constructor failures name `browseQuery table "…"` or `tableMutation table "…"`, preserve the
underlying cause, and name affected options, fields or indexes. Import-time manifest errors also
identify the module. A minified stack is not needed to identify the rejected definition.

| `browseQuery` rule      | Accepted definition / refusal reason                                                                                                                                                                                                                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Options                 | Only `schema`, `relations`, `table`, `contract`, `index`, `order`, `maxPageSize`, `constraints`, `args`, `context`, `version`, `policyVersion`, `cursor`, `budgets`. No custom handler, mapper, relations selection, middleware or search mode                                                                                               |
| Ownership               | Table belongs to the supplied relation registry, is non-variant, and the native schema uses exactly that registry's table objects. Registry/schema/DTO validation failures keep their original reason                                                                                                                                        |
| Public projection       | Full registry public DTO, including system identity fields; every field must be string, number, int64, boolean, null, id, literal or a union of those. Optionality is allowed. Array, object, bytes, record and any fields reject, with the offending field names. No subset projection option yet                                           |
| Index                   | Named, active, explicitly declared regular index with root scalar fields (plus system `_id`/`_creationTime`). Unknown/staged names list available active indexes; implicit `by_creation_time`/`by_id` need an explicit regular index. Native search indexes are identified separately. Nested paths/container fields reject with their names |
| Filters                 | Shared contract fields must exist and exactly match stored native domains and optionality. Fixed `constraints` must parse under that contract's bounded scalar filter grammar; errors retain field paths. Arbitrary residual semantics do not certify coverage                                                                               |
| Residual args           | Native Convex validators; `filters` and `paginationOpts` are reserved. The constructor owns both                                                                                                                                                                                                                                             |
| Ordering and page bound | `asc` or `desc`; `maxPageSize` is an integer 1..1000, default 100. Per-call count above the cap rejects with its configured value                                                                                                                                                                                                            |
| Cursor configuration    | Optional explicit `cursor` uses 1..32-character alphanumeric/underscore/hyphen `version`, `currentKeyId` and key IDs; nonempty key map of 32- or 64-byte Uint8Arrays, including current ID. Otherwise the engine resolves its documented server cursor environment at first pagination; this is a runtime configuration obligation           |
| Trusted adapter         | `context(host, residualArgs)` supplies the authorized managed reader. It cannot replace projection/execution. Host callbacks and policy changes require a version/policy revision; code identity is not fingerprinted. Read/byte/fanout budgets continue to apply                                                                            |

| `tableMutation` rule          | Accepted definition / refusal reason                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Options                       | Only `schema`, `relations`, `table`, `operation`, `fields`, `idArg`, `receipts`, `lifetimeMs`, `constraints`, `server`, `context`, `before`, `version`, `policyVersion`. No custom handler or undeclared effect                                                                                                          |
| Ownership and operation       | Exact registry/schema binding, non-variant registered table; operation is `insert`, `patch` or hard `remove`                                                                                                                                                                                                             |
| Lifetime                      | Positive safe-integer `lifetimeMs`; receipt retention must cover it                                                                                                                                                                                                                                                      |
| ID arg                        | Default `id`; begins with ASCII letter, then letters/digits/underscore. Cannot be a storage field, `constructor`, `prototype`, or a reserved transport/system name                                                                                                                                                       |
| Field names                   | Predictable/server/constraint fields must exist in storage. `__proto__`, `constructor`, `prototype`, `_sync`, `_id`, `_creationTime` and chosen `idArg` are reserved                                                                                                                                                     |
| Predictable validators        | Native storage validator JSON must match. Only the portable checks and wrappers listed in the write section above are accepted; error names unsupported operation and field. Check descriptions and native top-level optionality participate in fingerprints                                                             |
| Ownership of written fields   | Predictable fields cannot overlap server fillers or constraints. Server fillers cannot overlap constraints. `remove` declares no predictable or server-filled fields (constraints may still restrict the target)                                                                                                         |
| Constraints and server fields | Constraints are fixed Convex values cloned at definition time and encoded in metadata/fingerprint. Server fillers receive trusted scope only. These must satisfy storage on execution; they are not inferred from public args                                                                                            |
| Receipts and adapter          | Host must install the kit receipt table named by `receipts` with its protocol fields and `by_scope_key` index. Context must authorize every call, including receipt hits, and return a writer plus nonempty trusted viewer/tenant scope. These are execution obligations, not proof obtained by inspecting callback code |
| Validation hook               | `before` validates declared fields without a writer or replacement result. Do not hide effects in it or in auth adapters. Change versions when callback semantics change                                                                                                                                                 |
| Metadata bounds               | Definition fingerprint canonicalization is bounded (depth 16, 4096 nodes, 1,000,000 bytes, 1024 array items and 256 object fields). Oversized or non-Convex constraint metadata rejects with table context                                                                                                               |

Tenant authorization and index selection are separate. The measured two-tenant fixture has 20
interleaved rows per tenant: `by_score` plus tenant RLS reads **40 documents**, returning only the
caller's 20; `by_tenant_score: [tenant, score]` plus a **server-fixed tenant equality** reads **20**,
all from that tenant. These are documents yielded by the raw Convex index before managed policy,
not physical storage/prefetch bytes. Tenant RLS does not inject an index equality automatically.
Use a tenant-first index and trusted server constraint to avoid the scan. `browseQuery.constraints`
is currently definition-time fixed; its context callback cannot inject a per-request tenant bound.
For dynamic tenancy, an existing secured query can use
`engine(ctx).items.where({ tenant: trustedTenant }).orderBy('by_tenant_score').paginate(...)`;
it is exact-only in the manifest until a server-owned dynamic-constraint bridge exists. Never use
caller filters as the only tenant policy. All paths must still enforce RLS.

The trusted `context(host, residualArgs)` adapter supplies a managed reader, normally an existing
host auth/tenancy reader or `registerQueryReader(host.db, reader, { scope, rules, defaultPolicy })`.
It never receives client filters or pagination arguments. The host must keep access policy
independent of those arguments. The constructor cannot inspect the adapter's implementation.
Do not use a filter as an access-policy selector. Scope must include identity and effective grants.
The constructor owns filtering, fixed server constraints, index/direction, projection, bounded
continuation and split handling. There is no handler, mapper or result-replacing middleware.
Native search, relation selections, variants, nested/array public fields, custom post-processing
and computed top-N are rejected at definition time.

The semantic fingerprint includes scalar domains and optionality, the versioned operator and
combination grammar, table, index and index fields, order, public projection, fixed constraints,
residual validator JSON plus each top-level optional flag, and version/policyVersion. Object declaration order and callback identity
are excluded. Optional `version` and `policyVersion` default to `'1'`. Bump them when changing an
access policy in the adapter or changing stored-field meaning in a migration; those semantics
cannot be inferred from a function body. The fingerprint does not prove current authorisation.

## Generated manifests and derived previews

Run this against trusted app definition modules at build time, with Bun available:

```sh
bunx cvx-kit-sync-manifest convex --out src/sync-manifest.generated.ts
bunx cvx-kit-sync-manifest convex --out src/sync-manifest.generated.ts --check
```

Discovery imports TS/JS modules recursively, skipping `_generated`, hidden directories, schema,
Convex config, `__tests__` directories, and `*.fixture.*`, `*.test.*`, `*.spec.*` files.
Use repeatable `--ignore '<glob>'` for other import-only helpers; patterns match paths relative to
the functions root or scan directory. Names are relative to the **Convex functions root**, not
the scanned subdirectory. The CLI detects an ancestor `convex.json` (`functions`, default `convex`)
or ancestor `convex` directory; pass `--root apps/convex/src` when detection is ambiguous.
For example, `... apps/convex/src/api --root apps/convex/src` names `api/sync:customers`.
When `_generated/api` exists, discovery verifies every discovered name with `getFunctionName`
and rejects mismatches; keep that API current. Standalone roots without an API need explicit host
verification of the root (the generator cannot infer deployed names without it).
Generation imports the app: supply **all environment variables its modules require**, such as the
same `.env`/Bun `--env-file` configuration used by the backend build. This is local import execution,
not a deployment call. Import failures identify the module and the missing-environment error;
helpers that cannot execute under Bun must be excluded. It never calls query handlers. Definition-module side effects run
with the generator's privileges. `--querying path/to/src/querying.ts` supports source checkouts;
normal packed consumers omit it. Put output outside the functions directory where practical.
`--check` compares exact generated bytes and fails if absent or stale.

Format 1 is a function-name map. Constructor-owned entries contain `eligibility: 'coverage'`,
fingerprint, native scalar field JSON, public projection and order. Arbitrary public query
handlers contain `eligibility: 'exact'` and a fingerprint slot. Sharing the filter validator alone
never certifies handler behavior. Generated output imports only the browser-safe
`unsafeTrustGeneratedSyncManifest` from `cvx-kit/filters`; it imports no server app modules or
registry. `createSync({ manifest })` accepts the generated nominal type or exact-only structural
metadata. A handwritten coverage declaration fails type checking unless it explicitly calls this
loudly named trust escape hatch. That call accepts responsibility for all execution semantics.

After an exact miss, list and first-page resources inspect at most the 32 newest scope entries,
including unrelated entries in that bound. Each usable candidate must match function, resource
kind, scope, version, fingerprint, order, persistence mode and residual args. First-page candidates
also match page size and have a null start cursor. Policy reads enforce TTL and deletion markers.
Grids ignore derived previews entirely. The constructor currently registers paginated endpoints;
list coverage requires separately trusted metadata through the escape hatch. Arbitrary generated
list handlers remain exact-only.

Derived rows flow through the same observed collection. `utils.getState().coverage` is
`'complete'` or `'partial'` for a derived historical frame, and undefined for exact data or unknown coverage:

| Saved candidate and target                                                          | Outcome                           |
| ----------------------------------------------------------------------------------- | --------------------------------- |
| Exhausted broader result whose scalar conjunction contains the target               | Complete as of the saved snapshot |
| Truncated broader result, broadening such as Mine to All, or containment not proved | Partial matches only              |
| Hidden fields, unsupported predicates/domains, no usable candidate                  | Unknown; no derived rows          |

A preview is complete only if the saved broader result is exhausted (`isDone: true`) and
containment of the target is proved. A full but non-exhausted first page is partial even when every
currently matching row happens to fit. A larger cap alone does not prove completeness: the actual
saved answer must be exhausted, with no budget split. Completeness is historical, never a current
authorization or freshness claim.

Scalar evaluation supports eq, in, gt/gte/lt/lte for ordered domains, exists on optional fields,
and bounded and/or/not/fields composition. Completeness inference is deliberately narrower:
scalar conjunctions, finite eq/in implication and same-direction bounds. Supported boolean
composition can yield partial matches when containment cannot be proved. Arrays, relations,
variants and unknown operators are unsupported. Real kit query tests cover null versus missing,
int64 versus number, optional existence, strings and every operator listed here.

Previews are historical and do not establish current authorisation. They are never persisted as
exact results. List previews populate list rows. First-page previews populate the same query-scoped
page slot as the eventual exact answer, with this discriminated `SyncPageFrame<Row>` shape:

```ts
type SyncPageFrame<Row extends object> =
	| (PaginationResult<Row> & { derived: false })
	| {
			derived: true
			coverage: 'complete' | 'partial'
			page: readonly Row[]
			continueCursor: null
			isDone?: never
			pageStatus?: never
			splitCursor?: never
	  }

const frame = first.toArray[0]
const visibleRows = frame?.page ?? []
if (frame?.derived) {
	// Render these same rows with a saved-results indicator using frame.coverage.
	// There is no continuation to navigate from this frame.
} else if (frame && !frame.isDone) {
	const nextCursor: string = frame.continueCursor
	// Use nextCursor for an exact sync.paginated read when requested.
}
```

The derived variant omits `isDone`, `pageStatus` and `splitCursor`; `continueCursor` is null.
The exact variant preserves native pagination metadata and adds `derived: false`. Types require
narrowing before treating the cursor as a string or exhaustion as a boolean. The state is
`historical` with the same coverage marker for a derived frame, never `live`. There is no separate
`getPreview()` API. Grids still ignore derived previews and cannot navigate from one.

`preload()` may resolve from historical rows; `awaitSync()` still waits for the exact server answer
and accepted writes. The exact answer replaces the frame in place, including removing stale rows.
Exact refusal clears it and fences late discovery for that identity within the session. Received
peer identity invalidations retain the same denial fence, even if no source was mounted or the
source is reacquired after deletion finishes. Deletion/retry success does not clear that fence;
only an authoritative answer for the refusal identity does. All page sizes, cursors, cache versions,
orders, persistence modes and resource kinds share that fence, including already-mounted grids.
A durable tombstone preserves it for later sessions, including preview derivation. Scope/identity changes require a new session. Invalidation or eviction conservatively
clears derived previews and fences discovery in progress. Eviction alone is not a refusal.

Coverage requires the manifest object returned by `unsafeTrustGeneratedSyncManifest`, registered
in a private runtime WeakSet as well as nominally branded in TypeScript. A handwritten JavaScript
object, JSON object or copied manifest is exact-only even if it says `eligibility: 'coverage'`.
The explicit unsafe hatch is required to trust such a map; generated modules call it once. This
boundary does not authenticate a manifest's deployment or make arbitrary metadata safe.

Every queued mutation has one session registry record from admission through settlement, with one
owner: admission, durable queue, send, confirmation, peer receipt reconciliation or recovery.
Ownership changes never replace its caller promise or receipt. One terminal path settles that promise;
terminal execution or confirmation errors first archive original args durably. Failed archival retains
visible recovery work. Closing rejects local waits; explicit purge rejects removed waits. A successful
online, unheld `flushWrites()` settles all callers issued before it, even when a peer owns a lease or
a dependent was appended during another confirmation. It waits an active peer lease or its completion;
it cannot promise a deadline when the peer or a refresh does not settle. Offline/held flush only waits
local durability. A retryable error rejects flush while retaining its owned proposals and receipt keys.
Connected optimistic journals always replay surviving operations in original session issue order.

Confirmation is restartable work, separate from sending. A retryable query refresh does not stop the
live source, clear its rows, retire its optimistic journal, or resend the mutation. The journal retains
its original issue sequence until a fresh authoritative answer replaces it. The saved wire result is
not an early-success signal for the mutation promise: resolving at that point would change the
existing completion contract while the screen still shows a proposal. The caller therefore waits
for authoritative replacement and durable queue removal; `flushWrites()` rejects the retryable
attempt so hosts can recover independently of that pending promise. The same bounded exponential
backoff as sends schedules another confirmation; reconnect, explicit flush, resume and restart also
retry it. If refresh never succeeds, pending/confirming remains visible until recovery or close.
Close rejects the local caller and retires its local layer; the saved confirming entry survives and
reopens with its saved result, so recovery never needs a fresh mutation key or server effect.

Outbox admission reserves the measured JSON-serialized cost of a future `originalArgs` field,
including string escaping and field overhead. Dependency rewriting consumes that reservation;
quote, backslash and control-character payloads count toward the same configured byte cap.
