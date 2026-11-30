# Local collections with Convex

```tsx
import { createKit } from 'cvx-kit/sync'
import { indexedDbAdapter } from 'cvx-kit/sync/browser'
import { useLiveQuery } from '@tanstack/react-db'
import { useSyncExternalStore } from 'react'

// Create once under the authenticated app root; share it between screens.
const adapter = await indexedDbAdapter()
const kit = createKit({ client, adapter, scope: `${user.id}:${tenant.id}:${grantsVersion}` })
const contacts = kit.collection({
  id: 'contacts', query: api.contacts.list, args: { active: true },
  mutations: {
    archive: api.contacts.archive, // ordinary app mutation; live results update the collection
    rename: {
      mutation: api.contacts.rename,
      optimistic: (args, tx) => tx.update(args.id, d => { d.name = args.name }),
    },
    remove: { mutation: api.contacts.remove, optimistic: (args, tx) => tx.delete(args.id) },
  },
  queries: { detail: api.contacts.get }, // typed client.query passthrough, no engine cache
})
function Contacts() {
  const { data = [] } = useLiveQuery(q => q.from({ c: contacts }))
  const state = useSyncExternalStore(contacts.utils.subscribeState, contacts.utils.getState)
  const writes = useSyncExternalStore(contacts.utils.subscribeWrites, contacts.utils.getWriteState)
  return <div>
    <span>{state.status} · {writes.pendingCount} pending writes</span>
    {data.map(c => <button key={contacts.utils.getRowKey(c)}
      onClick={() => contacts.mutations.rename({ id: c._id, name: 'New name' })}>{c.name}</button>)}
  </div>
}
// Logout or a change of viewer, tenant or effective grants:
await kit.purge() // await durable deletion; handle failure before allowing another viewer to use storage
await kit.close()
// Then close/sign out the Convex client and create the next authenticated root with its own scope.
```

`kitCollection({ id, client, query, scope, ... })` is the standalone form. It returns a real TanStack DB collection: use it directly in `useLiveQuery`, joins and `createLiveQueryCollection`. Install optional peers `@tanstack/db` and, for React, `@tanstack/react-db`. No kit React wrapper is needed. Screens read this one local collection; saved rows appear first and Convex keeps it current. App mutations remain ordinary Convex mutations, built with the app's own auth, validation, commands, audit and triggers. No manifest or codegen is involved.

Queries may return an object, null, an array of objects, or a native Convex page. Keys default to `_id`; provide `getKey` otherwise. Args and mutation results are inferred from their function references. Args may be a thunk: call `utils.refresh()` after changing them. A paginated query requires `pageSize`; `loadMore()` reacquires a larger root prefix, retaining the prior frame until it answers. This uses one subscription and avoids holes between independently moving page boundaries. It is an accumulating prefix, with the endpoint's read limits, not the old adaptive infinite grid. Collection iteration follows TanStack key insertion order; use a live query's `orderBy` for display order. The engine retains started collections until scope close; clean up the authenticated root.

## Adapters and saved rows

| Entry | Constructor | Runtime |
| --- | --- | --- |
| `cvx-kit/sync` | `memoryAdapter()` (default) | Memory only; neither rows nor queued writes survive reload |
| `cvx-kit/sync/browser` | `await indexedDbAdapter(options?)` | IndexedDB, bounded operation deadlines, BroadcastChannel invalidation |
| `cvx-kit/sync/node` | `nodeAdapter(path)` | Node's `node:sqlite`; host filesystem permissions/encryption |
| `cvx-kit/sync/expo` | `await expoAdapter(database)` | Expo SQLite handle; tested through a multi-connection Node SQLite shim, not a device proof; host owns operation deadlines |
| `cvx-kit/sync/sqlite` | `await sqliteAdapter(database)` | Host async SQLite protocol; host owns operation deadlines |
| `cvx-kit/sync/auto` | `await autoAdapter(options?)` | Platform-conditioned selection; a supplied database must be used or rejected |

Browser bundles never import Node or Expo. Share one adapter per database. Adapters are host-owned: close them after closing their kits. `retention` sets TTL and entry/byte budgets; disk eviction leaves live rows and watches intact and suppresses rewriting the same evicted snapshot until the server result changes. `writes` sets queue `maxEntries` (default 1,000), `maxBytes` (4 MB) and retry delay. Bounds reject admission; inspect the mutation promise and write state. `checkPersistence`/`checkPersistenceReport` exercise driver contracts. Every driver call must settle, rejecting on its own deadline; core timeouts do not abandon potentially applied storage operations.

Saved data is historical, **not evidence of current authorisation**. Scope is a trusted host boundary, never a tenant/viewer value from an untrusted route. The host must change it when effective grants change. Historical rows can be visible until a fresh refusal arrives; a user whose grants were revoked while offline may see the previous scope's saved rows. Do not persist sensitive previews if that is unacceptable. A refusal fences scope + function name + canonical caller args, excluding pagination options; all shapes/collection ids for that call clear synchronously. Local and peer refusals tombstone matching saved entries. Only a fresh successful server answer can acknowledge a refusal. Cursor/transient failures do not set this fence. The detector recognises codes `FORBIDDEN`, `UNAUTHORIZED`, `access-denied`, `authorization-refused` (including nested error data), a message containing the words `Access refused`, or the exact message `denied`; use an explicit code for refusals. Durable marking/removal errors surface as `persistenceError`; retry them. If storage cannot record the tombstone, a later process cannot know: the host must stop using/erase that store before another session restores it. Optimistic rows are never saved as authoritative snapshots.

| Read status | Meaning |
| --- | --- |
| `loading` | No usable answer; never exposes saved rows in this state |
| `historical` | Saved rows; current authorisation and freshness unconfirmed |
| `live` | Authoritative result received while connected |
| `stale` | Last authoritative rows retained after disconnect; reconnect alone does not mark them fresh |
| `error` / `closed` | Read failure / closed scope; refusal and scope teardown clear rows |

`getState()` and `getWriteState()` return stable snapshots with matching subscriptions. Read state changes alongside collection publication. `persistenceError` is separate from network/read errors.

## Predictions and delivery

`optimistic(args, tx)` is a synchronous, deterministic, side-effect-free prediction. It edits plain row drafts: `insert`, `update`, `delete`; `tx.in(otherKitCollection)` explicitly edits another collection in the same session. Failed writes roll back only their own effects. Surviving operations rebase in original issue order; confirmation retains the proposal until authoritative refresh, avoiding a temporary return to old rows. These internals use pinned TanStack transaction/publication hooks. No mapping from raw `collection.insert/update/delete` to app commands is inferred: call the named `collection.mutations` methods.

For inserts prefer an app-chosen stable client key passed in the mutation args and stored by the server; the prediction must use that key. `tx.localId()` is a stable per-write temporary id for presentation. If the server returns the real id as a string, `utils.getRowKey` keeps the renderer's temporary key stable through confirmation. A server-generated id alone cannot prove that an interrupted insert landed: supply `landed(args, freshRows)` or use the optional server ledger below. Cross-query membership, sorting, relations and domain rules are the app's prediction responsibility. A wrong prediction is replaced by the server's answer.

Every declared mutation queues by default. A record is saved as `queued` before send, then saved as `sent` before being handed to Convex. The live Convex client owns retries of that same native call; the engine does not issue a second call while it is in flight. The write promise resolves after the server's result **and durable acknowledgement**, while `confirming` can remain visible until refresh succeeds. A missing refresh never silently drops a proposal. Purge, close and refusal synchronously fence new native handoffs, including writes awaiting admission, a claim or a fresh check. Close may finish saving an already accepted queued record for the next session. Discard cancels its local caller with an error and interrupts the runner's wait, so a never-settling abandoned call does not block subsequent delivery or flush. The abandoned SDK promise remains tracked for lifetime ownership until it settles. An already handed-off native call cannot be undone; purge/discard suppress its later acknowledgement and prediction publication in this session. Rejections remove the proposal and are recorded with original args; no optimistic rows enter snapshot storage.

| Mode | Restart of `queued` | Restart of `sent` | Cost / limit |
| --- | --- | --- | --- |
| Default, client delivery ledger | Send in order: it was never handed to Convex | Fetch fresh server rows; apply prediction as a no-op check, or call `landed`. Landed: discard; absent with proven-dead owner: resend; otherwise hold and report | No server additions. An accepted request can still commit after its client crashes, after a peer observes absence and replays it, causing two effects. Another client's overwrite/reversion can make an applied write look absent and cause replay (last write wins); not universal exactly-once |
| `serverLedger: true` on the kit | Resend with persistent clientId/sequence | Resend in order with the same envelope; server skips applied sequences | Exactly once within ledger retention, including increments/side effects in the Convex transaction; one indexed read + one write per new mutation, one row per device/scope/subject |

Only fresh server answers are used for a landed check, never device-restored rows. A live session remembers a durable `sent` marker that it has not handed to Convex: going offline or holding the queue at that boundary resumes automatically. After a crash that local knowledge is lost and the marker is conservatively ambiguous. Without prediction/`landed`, `onUncertain(write)` may return `retry` or `discard`; default holds the record and exposes `uncertain` in write state. The host can later call `retryWrite(id)` or `discardWrite(id)`. Related means intersecting declared collection targets; related later records wait, disjoint collections continue. Undeclared effects cannot establish a dependency. Queue order is the adapter's admission order, predictions use session issue order. Recovered fallback writes cannot recover an original return value, only their effect; the old caller disappeared on reload. Do not change an alias's operation while old records remain: no server fingerprint can validate an arbitrary ordinary mutation definition. Migrate/purge incompatible queues on deployment. Peer writes renew delivery leases every 10 seconds while active, but lease expiry never proves death. Any claimed `sent` record without a native call known to this session is reconciled from its current durable state. A positive landed check drops it. A negative check permits automatic replay only when its fresh query started after matching adapter proof established that its owning session was gone; otherwise it becomes uncertain. A delayed negative answer obtained before death cannot authorize replay. Each recovery decision revalidates the durable claim and original sender before changing the record. An explicit retry is a host-authorized new attempt. Legacy records without an advertised ownership capability also hold conservatively. Server-ledger mode enforces scope-wide FIFO, including across collections and peer sessions; every unresolved predecessor (including uncertain, held and undeclared writes) waits rather than sending a later sequence. Explicit discard permanently retires that sequence; the server permits the resulting gap. Discard cannot cancel a native call already sent: if a later sequence reaches the server first, an earlier discarded call is skipped by the high-water mark. Register all of the kit's mutation collections when resuming its queue. Fallback mode permits disjoint targets to pass an uncertain record.

| Adapter | Proof of owner death for an absent effect |
| --- | --- |
| Memory | Process-local session registry; queues do not survive process death |
| IndexedDB | Each session retains a scope/session Web Lock for its lifetime. A suspended tab retains it; a closed/crashed tab releases it. `ifAvailable` acquisition proves death and permits common single-tab reload recovery. Without `navigator.locks` (or for records created without it), hold |
| Expo | Process-local session registry under the explicit **single app instance** assumption; a restarted app proves the previous owner gone. Multiple simultaneous app processes are unsupported for this inference |
| Node / generic SQLite | No cross-process death proof is supplied; hold absent sent effects for explicit retry, `landed` positive evidence or server-ledger replay |

The ownership capability is persisted with `sent`, so a peer with Web Locks cannot mistake an active owner that never held a lock for a dead one. `openSession` is the adapter capability: its `isAlive` may return false only as proof, never from elapsed time. Drivers release lifetime ownership after session close and settlement of any native call that can still land; actual platform death releases its locks. This proves client death, not server transaction cancellation: an already accepted mutation may still commit after death and after an absence-based replay. Fallback automatic replay is best effort and can duplicate that effect even without another client overwriting data. Use the optional server ledger for deduplication across this window.

| Operation | Waits for / outcome | Next action on rejection |
| --- | --- | --- |
| Mutation promise | Durable admission, native result/rejection, durable ack; refresh may still be `confirming` | Inspect failed/uncertain/error state; fix storage or explicitly decide uncertainty |
| `flushWrites()` | Current admission/drain and confirming refresh while online; offline returns after admission; held/uncertain work remains observable | Restore connectivity/storage, resume or decide uncertain records; no blanket success claim |
| `awaitSync()` | First authoritative subscription answer and session durability work | Handle refusal/network error; `retryPersistence()` for storage failures |
| `retryPersistence()` | Marker loading, outstanding invalidation/grant work and queue retry | Correct the adapter; retry; errors clear after durable success |
| `purge()` | Synchronous local clear, durable scope tombstone, rows/outbox deletion | Keep the scope unavailable until retry succeeds or host erases storage |
| `close()` | Stop watches/predictions and await outstanding durability ledger work; queued records survive | Recover storage and retry; a driver call that never settles blocks it |

## Optional server ledger on ordinary mutations

```ts
// convex/schema.ts
import { SYNC_ENGINE_TABLE, syncEngineTable } from 'cvx-kit/sync/server'
export default defineSchema({ contacts, [SYNC_ENGINE_TABLE]: syncEngineTable() })

// convex/contacts.ts — use the app's existing plain or kit auth mutation builder
import { syncEngineMutation } from 'cvx-kit/sync/server'
const engineMutation = syncEngineMutation(appMutation)
export const rename = engineMutation({
  args: { id: v.id('contacts'), name: v.string() },
  handler: async (ctx, args) => { await ctx.db.patch(args.id, { name: args.name }); return args.id },
})
// Client: createKit({ client, adapter, scope, serverLedger: true })
```

`sync_engine` is the closest legal name: Convex reserves leading-underscore table names, including `__sync_engine`. One exported constant owns the name. `syncEngineArgs` composes the optional `_sync` validator; `applySyncEngine(ctx, args._sync, () => handler())` is the direct helper if a wrapper does not fit. A call without `_sync` behaves as before. Auth customisations still run; the authenticated `identity.subject` comes from the server, never args. Random clientId is generated per adapter/device/scope; subject + clientId is the indexed key. No tenant column is required for deduplication: tenant isolation remains in the app's ordinary handler and the client scope. Multiple issuers must make subjects unique (or use separate deployments). No public engine query or cleanup endpoint is supplied.

Sequences must be positive safe integers. `seq <= lastSeq` skips and returns `{ _sync: 'already-applied' }`, not the original result. Larger sequences run and advance atomically; gaps are allowed because failed/rejected Convex transactions cannot advance the row. A client can skip its own future work by jumping ahead, but cannot update another subject's row. This is a delivery high-water mark, not a business authorisation mechanism or a receipt/result store. It covers transactional Convex effects, not an action/external service outside the transaction. Use it on **every** declared mutation when enabling the mode. Do not share the clientId across simultaneous engines or incompatible scopes.

`cleanupSyncEngine(ctx, { olderThan, limit })` removes at most 1,000 idle rows through the updatedAt index. Call it only from an internal maintenance mutation. Retain rows longer than the longest supported offline interval: cleanup ends the exactly-once window, and a very old client can replay a previously applied effect. This bound is explicit; no finite cleanup policy can promise indefinite deduplication.

Adopt the engine where saved startup rows, local joins or offline commands justify its bundle/storage cost. Cold reads still wait for Convex. Screens already kept warm by existing hooks may see little improvement. Memory is useful for local joins/predictions, not durable startup. Measure the app's real network and data shape before moving an entire application.

`retryWrite(id)` replaces only a settled, ambiguously rejected native call, preserving its write id and server-ledger sequence. Pending native calls and successful calls awaiting durable acknowledgement are reused. Terminal server rejections are already settled: invoke the named mutation again to make a new write; `retryWrite` reports this explicitly.

A throwing prediction does not cancel the ordinary server command. The engine rolls back all partial edits from that callback and sends without that prediction; `getWriteState().predictionErrors` exposes `{ id, message }` diagnostics, retained after success until purge/session teardown (bounded by `writes.maxEntries`, default 1,000). The command promise still reports its own server outcome. Fix the prediction before relying on recovery inference. Lifetime-ownership acquisition failures prevent handoff and can be retried after the platform recovers.

Collection close is not platform death: if its native call remains pending, its lifetime ownership proof remains held until that call settles or the platform terminates. Close still fences handoffs and settles local callers immediately; it does not wait indefinitely for that SDK call.

A held queue pauses sends, not explicit host decisions: `discardWrite` still removes a pending record while held, and it cannot reappear when the host resumes. `retryWrite` may authorize another attempt while held; sending waits for resume.

Native delivery has one synchronous handoff gate. It checks the current run, write revision, connectivity, hold/purge/close state, durable claim and sender after subscriber notifications; it registers the SDK call and lifetime ownership before calling the native client. Subscriber-triggered purge, close or discard cannot start a later call from that old run. Recovery queries and host uncertainty callbacks are interruptible by those same decisions; interrupting a wait does not undo a server call already made. A cancelled host callback's returned promise remains observed, so a later rejection does not escape as an unhandled rejection. Presentation retry timers are cancelled on close.

Local caller settlement follows durable terminal evidence independently of the drain generation or current lease owner. Each session records its own native result or rejection as soon as it arrives. On discovering a removed row, it settles with that known outcome; if no local outcome is known, it rejects with an explicit retirement error rather than inventing a result. A hold can defer presentation/refresh but cannot strand a caller after durable acknowledgement. Close and purge retire callers explicitly.
