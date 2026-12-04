# Local collections with Convex

`cvx-kit/sync` is a supported module. Chrome is the priority browser.

## Stability

The 2.x compatibility promise covers the application exports, options and documented contracts of `cvx-kit/sync`, its adapter entries and `KitScope` from `cvx-kit/react`, except the explicitly experimental adapter SPI listed below. Breaking changes require a major version. Scope isolation, durable fencing for every server query refusal and the documented write receipts are part of that promise. Saved rows remain historical data, not proof of current access; the host must supply the correct viewer scope and close it during identity changes.

### Export inventory and adapter SPI

The following inventory covers the package's sync entry points and their built declarations. Names grouped in a row have the same stability classification. These are exports, not deep-import paths into `dist/sync`.

| Entry | Exported names | Contract |
| --- | --- | --- |
| `cvx-kit/sync` | `createKit`, `kitCollection`, `KitClient`, `KitOptions`, `KitCollectionOptions`, `KitCollection`, `KitUtils`, `KitState` | Supported kit, collection and read-state API described below. |
| `cvx-kit/sync` | `createWriteTrace`, `WriteTrace`, `WriteTraceSnapshot` | Supported opt-in, in-memory outstanding caller diagnostics; see below. |
| `cvx-kit/sync` | `KitEditor`, `KitMutationOptions`, `DeliveryReply`, `KitWriteState`, `UncertainWrite` | Supported prediction, mutation and write-state API. `KitMutationOptions` wraps `mutation` with optional `key`, `matches`, `optimistic` and `landed` callbacks. `UncertainWrite` is the readonly `{ id, name, args, collectionId }` input to uncertainty handling, also used as the base of pending entries; it does not itself mean a write is uncertain. |
| `cvx-kit/sync` | `SyncRetention`, `memoryAdapter`, `checkPersistence`, `checkPersistenceReport`, `PersistenceCheckReport`, `StorageErasureResult` | Supported retention options, adapter and checks. `SyncRetention` is the entry/byte/TTL policy without the driver clock. `StorageErasureResult` is `{ code: 'STORAGE_ERASED', storageErased: true }`. |
| `cvx-kit/sync` | `WritesPurgedError`, `WriteOutcomeUnknownError`, `lastKnownScope`, `openedScopeRegistry`, `ScopeRetiredError`, `ScopeCleanupResult` | Supported receipt errors and scope lifecycle helpers described below. |
| `cvx-kit/sync` | `createMemoryInvalidationChannel` | Supported synchronous, process-local channel; share its instance between sessions sharing storage. It does not communicate across tabs or processes. |
| `cvx-kit/sync` | `SyncPersistence`, `SnapshotEntry`, `RetentionPolicy`, `RestorePolicy`, `Admission`, `MarkerVersion`, `PersistenceCleanup`, `ScopeRegistryPersistence`, `snapshotRefusalIdentity`, `SyncInvalidation`, `SyncInvalidationChannel`, `SyncQueuedWrite`, `SyncFailedWrite`, `SyncOutboxState` | Experimental adapter SPI, outside the 2.x compatibility promise; see below. |
| `cvx-kit/sync/browser` | `indexedDbAdapter`, `BrowserPersistenceOptions`, `eraseIndexedDbStorage`, `PersistenceUnavailableError`, `StorageErasurePendingError`, `createBrowserInvalidationChannel` | Supported IndexedDB options, erasure and browser channel API. |
| `cvx-kit/sync/node` | `nodeAdapter`, `eraseNodeStorage` | Supported Node storage API. |
| `cvx-kit/sync/sqlite` | `sqliteAdapter`, `eraseSQLiteStorage` | Supported host SQLite adapter and erasure API. |
| `cvx-kit/sync/sqlite` | `SQLiteTransaction`, `SQLiteHandle` | Experimental host-driver SPI, outside the 2.x compatibility promise. |
| `cvx-kit/sync/expo` | `expoAdapter`, `eraseSQLiteStorage` | Supported Expo adapter and erasure API. |
| `cvx-kit/sync/auto` | `autoAdapter`, `AutoPersistenceOptions`, `SelectedPersistence`, `PersistenceUnavailableError` | Supported on every export condition: browser, Node, React Native and default. |
| `cvx-kit/sync/server` | `SYNC_ENGINE_TABLE`, `syncEngineArgs`, `SyncEngineEnvelope`, `SyncEngineContext`, `SyncEngineScope`, `syncEngineTable`, `syncEngineKTable`, `syncEngineRules`, `applySyncEngine`, `syncEngineMutation`, `cleanupSyncEngine` | Supported optional server-ledger API described below. |
| `cvx-kit/sync/testing` | `testKit` (including `testKit.loading`, `testKit.error`) | Supported network-free fixture API described below. |
| `cvx-kit/react` (sync integration only) | `KitScope` | Supported scope/authentication integration described below; other React exports are outside this inventory. |

**Experimental adapter SPI:** these exports remain available, but their signatures and storage representation may change within 2.x. Custom adapter authors must review upgrades and run persistence conformance checks. This exception does not weaken the supported built-in adapters' documented privacy, refusal, erasure or receipt guarantees.

- `SyncPersistence` is the atomic snapshot/marker/outbox driver; `ScopeRegistryPersistence` supplies durable scope inventory and activation/retirement epochs. Transaction exclusion, conditional marker acknowledgement and bounded settlement are required; a pre-read followed by an unguarded write is insufficient.
- `SnapshotEntry` describes key/byte/last-used metadata. `RestorePolicy` supplies `now` and `ttlMs`; `RetentionPolicy` adds entry/byte budgets. `Admission` returns `{ admitted, evicted }`. `MarkerVersion` is a key plus generation receipt. `PersistenceCleanup` reports conformance-check cleanup, not application scope cleanup.
- `snapshotRefusalIdentity(storageKey)` derives the durable refusal identity covering a snapshot key (or returns `undefined` for an unrecognized key). Do not acknowledge that marker merely because snapshot deletion completed.
- `SyncInvalidation` and `SyncInvalidationChannel` define ordered per-origin invalidation, eviction, recovery, queue and retirement messages. Recovery requests fresh evidence; it never grants access. The memory channel factory above is supported; custom message/driver implementations use this SPI.
- `SyncQueuedWrite`, `SyncFailedWrite` and `SyncOutboxState` describe encoded durable queue records and metadata, not the decoded `KitWriteState` UI snapshot. Hosts must not edit persisted records to force delivery or infer completion from a lease.
- `SQLiteTransaction` and `SQLiteHandle` describe the host's async SQL and transaction boundary. Hosts own operation deadlines and must exclude late effects after a timed-out operation.

Before 2.0, the prereleases introduced the core API, lazy collection retention, delivery state, refusal recovery and cross-tab fencing in stages. Stable 2.x covers all documented application contracts listed here; prerelease adopters should compare their installed version with this guide.

Native freshness checks depend on private Convex SDK state. Native sync has been verified on Convex **1.46.0–1.51.1** (the seven published stable releases in that interval). Later versions allowed by the declared `convex ^1.46.0` peer range remain unverified. The runtime guard checks structure, not a version allowlist; a matching shape does not certify future SDK semantics. Missing freshness evidence denies authoritative saving, refusal acknowledgement and write delivery; fresh reads reject. Missing or changed replay hooks produce a coded diagnostic and stop replay inspection. The compatibility gate included timing/liveness failures before passing reruns; this is controlled compatibility evidence, not production certification. Custom transports own their fresh-answer and identity evidence.

Acceptance covers Chromium and a local Convex backend; the Chromium sync fixtures use controlled protocol responses. Safari, Firefox, hosted production authentication and a real Expo device are not certified by those checks. Expo SQLite uses a stand-in in the adapter suite. The optional `@tanstack/db` peer remains `^1.0.0-rc.1.5`, tested at `1.0.0-rc.1.5`; upstream has no stable 1.x in the release audit's registry snapshot.

Minor releases may refine scheduling, human-readable diagnostics and server-error classification while preserving the documented privacy rules and public contracts. Exact milliseconds and callback counts are not guaranteed. Public status meanings, typed error codes and documented fallback codes are not exempt from the major-only breaking-change rule. By default every server query error hides the failing client’s query rows, erases saved snapshots and durably fences later restoration. Structured errors with `.data` fence peers until recovery; the first plain error in a cycle also asks peers for their own fresh answer immediately. Use the documented `isRefusal` override for a host-owned policy.

`createKit`, `kit.collection(...)`, `indexedDbAdapter()` and `KitScope` keep synchronous declarations. A collection is a real TanStack DB collection immediately, so existing `useLiveQuery`, joins and `createLiveQueryCollection` consumers keep their imports. In browsers, creating the kit starts loading the sync engine in parallel with Convex connection/authentication; creating the adapter starts loading and opening IndexedDB separately. Neither is awaited on the authentication path. A failed engine load reports collection error state and the scope error channel used by `KitScope onError`.

The engine is deferred; TanStack DB's collection core remains in the declaration entry, and an app's static `useLiveQuery` import retains its query engine too. To defer those dependencies, place the consumer and its imports in an application lazy module. Server imports and unused declarations do not start loading the sync engine; using a collection starts it. Adapter construction may open the database independently of scope selection; pending scopes still perform no scoped storage operations.

## Numbered invariants

These guarantees apply when the host supplies the correct viewer scope and authentication evidence, and the adapter satisfies its atomicity, durability and settlement contract. The linked tests are focused proof cases, not exhaustive interleaving or platform certification.

1. **Scope isolation:** after leaving a string scope, pending collections and existing projections expose none of that scope's rows; pending performs no scoped persistence or delivery. See [Confirm the viewer](#confirm-the-viewer-before-opening-a-scope); [scope-transition proof](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-leave-scope-invariant.test.ts).
2. **Refusal fencing:** with the default policy, every server query refusal erases its snapshots and prevents historical restoration across reload, new clients and offline use. Peers hide matching rows; a plain refusal immediately requests each peer’s own fresh answer once per cycle, while a structured refusal waits for recovery. A successful peer can display live rows without clearing another origin’s unresolved durable refusal. See [Adapters and saved rows](#adapters-and-saved-rows) and the cycle rule below; [refusal proof](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-refusal-recovery-fencing.test.ts).
3. **Guarded delivery and recovery:** durable admission is separate from server completion. Delivery requires confirmed scope authority and storage/activation gates; interrupted sent work is not blindly resent. Exactly-once application requires the optional transactional server ledger, not a timer or client lease. A mutation the Convex SDK re-sends after a reconnect keeps its session and request ID, and Convex does not apply it again, whether a kit write or a plain call; a function log can still list one write twice, because Convex logs an attempt aborted by a write conflict with another client's mutation (`willRetry: true` in `convex logs --jsonl`, an extra "Function executed" line with `--success`) before the retry that commits. See [Predictions and delivery](#predictions-and-delivery) and [Optional server ledger](#optional-server-ledger-on-ordinary-mutations); [delivery model](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-delivery-model.test.ts).
4. **Durable erasure:** successful awaited purge/cleanup reports completed local deletion under the documented storage protocol; errors remain observable. Cleanup cannot undo work already handed to the server. See [Storage readiness and ordered scope cleanup](#storage-readiness-and-ordered-scope-cleanup) and [Opening from the last known scope](#opening-from-the-last-known-scope); [erasure proof](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/sync-protocol-erasure.test.ts), [epoch proof](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/sync-epoch-transaction.test.ts).
5. **Caller settlement:** once the corresponding durable operation settles, terminal close/purge/discard and known server outcomes cannot leave local callers stranded. Detachment deliberately leaves stored callers pending for same-scope adoption; terminal close distinguishes stored-unsent work from an unknown sent outcome. Never-settling custom driver calls are outside this guarantee. See [Predictions and delivery](#predictions-and-delivery); [settlement proof](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-delivery-settlement.test.ts), [close proof](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-standalone-close.test.ts).

## Confirm the viewer before opening a scope

Use **`scope: null` during an in-page user/organisation switch or sign-out**. After a kit has had a string scope, pending collections are empty and non-live; the shared SDK's cached rows cannot repaint them. Pending never accesses the supplied adapter or channel: it restores no saved rows, saves no snapshots, acknowledges no durable refusal, delivers no queued command and retires no foreign write. An initially pending kit that has never opened a scope may display the SDK's live rows. Mutations reject locally while pending; they are not queued for another viewer. `resumeWrites()` cannot bypass this gate.

For a **fresh page load with a new Convex client**, create the client and kit together in router context with `scope: null`, then make the first `setScope(sessionScope)` request from the host's server session.

- Saved rows and queued predictions restore immediately, including offline, as historical data. They may reflect permissions from the last visit.

- New mutations on this fresh-load preview are admitted into that scope’s durable outbox, show their optimistic predictions and leave their caller promises pending, including offline.

- Until this client’s source has the required server evidence, no new source snapshot is saved, no refusal is cleared, no write is delivered and no foreign write is retired. Delivery waits for connectivity, resynchronization, confirmed identity and completion of `beforeScope(scope, { confirmed: true })`, when configured. `flushWrites()`, `resumeWrites()` and `retryWrite()` cannot bypass that wait.

- A first refusal with the required identity evidence clears the historical rows and predictions without sending the queued writes. Anonymous failures during authenticated initialization do not authorize scoped changes; the host must still close the scope when authentication fails. If authentication ends unauthenticated, `KitScope` sets null and also hides them.

- The records remain in their original scope: detachment leaves callers pending, a later confirmed open of the same scope adopts them, terminal close rejects with `WRITE_STORED_ON_CLOSE`, and explicit unsent purge rejects with `WRITES_PURGED`.

- The native preview test accepts the client's current blank state before connecting or on its first connection: both identity versions are zero, no token is applied, and no remote outcomes remain. This includes an initial token fetch that is still pending. Applied tokens, current remote outcomes and reconnects exclude preview.

- This is a current-state predicate, not lifetime proof: removed anonymous results or a token applied and cleared before the first connection can leave that blank state again.

- The kit separately retains one matching initial designation; a failed or superseded first string request, leaving that scope, purge, or reconnect revokes preview and provisional mutation admission. A later blank client state does not restore the designation.

- Custom transports retain their explicit host-owned semantics. Apps that cannot show saved permissions offline must wait for current grants instead.

Native SDK string scopes default to **`auth: true`**. Publication, snapshot persistence, refusal acknowledgement, foreign-write retirement and native mutation handoff require an applied token (`hasAuth() === true`), a positive local identity version matching the remote version, and synchronized source evidence. Anonymous success during a pending or failed token fetch cannot confirm an authenticated scope or release its queued writes. The initial historical preview can still admit writes locally; those writes wait for authenticated confirmation and confirmed preparation.

For an intentionally anonymous app, explicitly opt out on the kit or standalone collection and use an anonymous storage partition:

```ts
const publicKit = createKit({ client, adapter, scope: 'anonymous:public', auth: false })
// Standalone equivalent: kitCollection({ client, adapter, scope: 'anonymous:public', auth: false, ... })
```

`auth: false` permits anonymous synchronized source evidence; it does not isolate authenticated SDK caches or make a viewer-specific scope safe for anonymous use. Keep its partition separate from private viewer partitions. Custom clients/transports without native identity versions continue to use host-owned evidence semantics. `testKit` defaults to `auth: false` for network-free fixtures; pass an explicit `auth` override when testing the policy.

A standalone `kitCollection` with `auth: false` may restore its anonymous partition's saved rows even after the SDK closes. This grants no source publication or mutation delivery authority. A `createKit` collection still requires its retained initial designation or current evidence to restore saved rows after scope changes.

While the same scope remains open, retaining rows also retains a row-bearing status (`historical`, `stale` or `live`); confirmation does not reset saved rows to `loading`. A query refusal clears those rows immediately but keeps its subscription alive. The durable refusal recovery rule in “Adapters and saved rows” applies to plain and structured failures across reopening as well as within one subscription. Collection error state provides a readable `error.message` and `error.code`; an untyped query failure uses `QUERY_FAILED`.

An identity or resynchronization transition rechecks the current source and wakes delivery even if its result is unchanged. Finishing confirmed preparation and registering the replacement source also recheck delivery; an offline queue does not retry in a tight loop.
While waiting, `getWriteState()` exposes `canDeliver: false`, `pendingCount > 0` and queued `pending` entries; it does not invent a refusal hold (`held` stays false unless an actual hold applies). `online` reports transport connectivity; `canDeliver` additionally requires current identity/source evidence and completed preparation. An open socket can be online while delivery waits for confirmation. A screen can say “will be sent when you are back online/signed in.” Other unconfirmed opens still reject promptly and store nothing: `scope: null`, a reused/connected client with an applied but unconfirmed identity, or a failed/rejected scope open.

Consumed native queries subscribe when the consumer mounts, including paginated queries, while scope preparation continues. With `openedScopeRegistry`, each session open requires one durable check that the captured scope lifetime is ACTIVE at its bound epoch. The shell, engine and saved-preview restoration share that open-time authority result. The read starts with browser kit creation or the first scope request, alongside storage opening, and repeats for a new lifetime after reopening or reactivation. Once it passes, a current server answer publishes synchronously in its SDK callback using current viewer/query evidence. If the read is still pending, publication waits and rechecks the current session and strict viewer evidence; an applied different token or an unconfirmed refresh cannot reuse the waiting answer. Kits without the registry have no registry lifetime to check. After opening, channel retirement notifications clear displayed rows, while every durable snapshot, outbox update and handoff remains epoch-fenced in its own storage transaction.

Once lifetime authority and current-viewer source checks pass, valid native rows publish without waiting for confirmed `beforeScope` or storage activation. `live` describes those server rows; it does not mean persistence or delivery is ready. Any rejection of the confirmed host hook clears the rows and leaves them non-live; `KitScope` reports the error through `onError`. Retry with `kit.setScope(scope)`. An internal storage failure after a successful hook can leave already-authorized rows readable with `canDeliver: false`. A local storage error is not a server refusal. Refusal, retirement, scope leave and close still fence affected rows and dependents. Display never clears a durable refusal marker or authorizes saving or sending. Custom transports retain their preparation-gated display contract.

`await kit.setScope(scope)` is the barrier for the activation requested by that call. During confirmed opening it waits for confirmed `beforeScope` and authority checks. An initial provisional open can finish before authentication; its promise does not wait for a future confirmation. Once the viewer is confirmed, await `kit.setScope(scope)` again to join the current activation. Do not use `live` as that barrier. `canDeliver` reports current sending eligibility, including transport, identity and configured preparation; it does not certify that every marker read or `setScope` verification has completed. `flushWrites()` during confirmation still rejects; await the confirmed scope request, then flush if the app needs to wait for local writes to settle.

Measured with one production application's router-context configuration and scope registry enabled (30 interleaved hook/kit pairs per array, singleton and paginated case): at RTT 0, first Authenticate was 27–30 ms later than plain hooks and live rows were about 31 ms later. Live rows were about 20 ms behind at RTT 20, 8 ms at RTT 50 and 7 ms at RTT 80. Saved rows appeared about 40 ms ahead of hooks at RTT 50 and 85 ms ahead at RTT 80; they did not beat hooks at RTT 20. Starting the durable lifetime read at session open removes the extra round trip from per-answer validation. The read finished before the first answer in all 270 measured pairs at RTT 20/50/80; at RTT 0, all 90 first answers arrived before it and waited for strict current viewer evidence. Compared with the earlier epoch-only revision, individual live-row medians differed by −1.0 to +2.0 ms across registry-on/off cases; the target of no regression was not met in every cell. These controlled browser measurements include the page's TanStack DB/collection shell graph, module loading and React/provider scheduling, and are not device or backend guarantees. They do not support a claim of live rows within 5 ms of hooks.

Saved data can supply the initial historical frame only while its scope and storage checks remain valid. Once a valid current server answer is available, a later saved read cannot replace it or restore old page cursors. Empty arrays, `null` and empty pages also count as current answers.

**The fast path trusts the host’s initial scope.** Derive it from the same server session that issues the Convex token. If the host supplies A’s scope while the confirmed token is B, A’s saved rows are shown first; a successful authenticated source can then send A’s queued commands as B and overwrite A’s snapshot. Do not use a remembered hint for this fast path unless the app accepts those risks. SDK freshness does not bind a scope string to a token.

A valid `kit.collection(...)` declaration is safe during pending, scope switching and confirmed `beforeScope` preparation, including when a screen first mounts in that window. Repeating the same id and definition returns the same handle. A new handle stays empty/loading until it has eligible saved rows or a valid current-viewer answer; native display can start during same-scope confirmed preparation. Declarations and live-query subscriptions do not require the host to catch a transient switching error. Terminal `kit.close()` prevents further declarations. Reusing an id with a different definition remains a declaration error.

For TanStack Start, **create the Convex client and kit together in router context (`getContext`)**, before screen rendering. Start with `scope: null`; make the first `setScope(sessionScope)` request from the same server session that issues the Convex token. This keeps the initial saved-row path available while that first token is loading. Create collections once in that context and share their handles between screens. Pass only serializable session data through `beforeLoad`; keep the client, kit and adapter in the non-serializing context.

```ts
// Host router-context factory: once per browser router, never a server process singleton.
function getContext() {
	const client = new ConvexReactClient(convexUrl)
	const kit = createKit({ client, adapter: indexedDbAdapter(), scope: null })
	const contacts = kit.collection({ id: 'contacts', query: api.contacts.list })
	return { client, kit, contacts }
}
// beforeLoad: return only the scope string derived from the token's server session.
async function beforeLoad() {
	const session = await getAuth()
	return { scope: session.user ? scopeFromSession(session) : null }
}
// Client router initialization, once the serialized session scope is available:
await context.kit.setScope(sessionScope)
```

`getContext`, `getAuth` and `scopeFromSession` are host-defined helpers. Use one canonical scope builder for the initial session and subsequent confirmed scopes. String scopes use the authenticated native policy by default. Apps without authentication must explicitly pass `auth: false` and use a stable anonymous storage partition. `scope` remains required; omission/`undefined` is not an anonymous scope.

The first non-null `setScope` can establish the initial preview if this kit has never requested a string scope and the client still passes the fresh-client test. `KitScope` preserves that matching initial scope during auth loading. It does not restore this privilege after a failed first string open, sign-out, a different scope or reconnect. If the token is already applied, construct the client and kit earlier to use the blank-state preview; a later call cannot infer the client’s lifetime history. `scope` remains required: use explicit `null` while waiting for the scope string. Do not put client objects, kits or adapters in the serialized loader result.

`beforeScope(scope, { confirmed })` samples the native viewer identity. A confirmed viewer remains confirmed while transport resynchronization or optimistic mutations are pending; delivery still waits for the full evidence rule and completion of confirmed preparation.

The same collection objects, mutation aliases and state subscriptions remain usable across switches. A changed scope synchronously fences writes, cancels old reads and clears old kit rows; it then closes the old session and starts the next scope's restore/subscriptions, or enters pending for `null`. The promise waits for old-session durability and installation of the replacement source, not for a server answer: use `contacts.utils.awaitSync()` to await rows. Calls are serialized and the last request wins; superseded scopes are not opened. A superseded request may resolve without its scope becoming current: hosts needing ownership proof must check their own identity/request generation after awaiting it. The same value keeps the session and verifies that storage is usable. If storage rejects a scope change, the kit stays fenced and empty; a later `setScope` (including the same value) retries the old scope’s durability before opening the requested scope. Writes during switching or pending reject locally. Saved rows and queued commands stay in their original scope; nothing migrates, and reopening that scope can resume its queue. A native call already handed to Convex cannot be undone. Closing or switching cancels its old presentation, not the logical result of an accepted durable command: its caller remains pending until delivery settles, including when that scope reopens on the same client and adapter. Promises cannot survive a page reload.

**Set `null` before starting a user or organisation switch on a client that stays alive.** Await that switch before changing client auth, then confirm the new viewer before opening their string scope. Include the organisation in the scope whenever rows differ by organisation (and an effective-grants revision when needed). A full page reload creates a new client and has no previous-viewer SDK cache. After leaving a string scope, pending stays empty until the next scope opens. `setScope` clears kit state, not the app's shared SDK cache. A deliberate local purge followed by pending sign-out clears rows with `loading`, without a read-error flash. Use `kit.purge()` separately when the host needs durable erasure; scope switching deliberately preserves queued work. The kit retains matching native query/argument subscriptions while attaching the next scope; saved-to-confirmed does not restart the subscription. Paginated range changes can still require their own subscriptions.

React: render **`KitScope` underneath `ConvexProviderWithAuth`**, alongside your screens. It reads `useConvexAuth()` from that provider and drives the router-context kit; it renders nothing and accepts `kit`, `scope`, optional `identity` and `onError`.

```tsx
import { KitScope } from 'cvx-kit/react'
import { useState } from 'react'

// In the authenticated router shell; identity and sessionScope come from the token's session.
const [scopeError, setScopeError] = useState<unknown>(null)
const retryScope = () =>
	void kit.setScope(sessionScope).then(() => setScopeError(null), setScopeError)

;<ConvexProviderWithAuth client={client} useAuth={useAuthAdapter}>
	<KitScope
		kit={kit}
		identity={sessionIdentity} // viewer + organisation; null when signed out
		scope={sessionScope} // may also include the effective-grants revision
		onError={setScopeError}
	/>
	{scopeError !== null && (
		<div role="alert">
			Local data unavailable. <button onClick={retryScope}>Retry</button>
		</div>
	)}
	<App />
</ConvexProviderWithAuth>
```

`KitScope` preserves a matching fresh initial scope while Convex is loading, so its saved rows can render before confirmation. If auth finishes unauthenticated, it sets null and hides those rows. Subsequent opens require `!isLoading && isAuthenticated`; sign-out and unmount set null.

**Sign-out hides rows; it does not erase the device.** `KitScope` sets null on sign-out/unmount, but saved snapshots and queued/failed writes remain until the app explicitly purges them. Put `await kit.purge()` in the sign-out action **before** changing scope to null or redirecting to WorkOS's full-page sign-out. Purging after null would target the pending session, not the departing viewer. Before purging, check the relevant collections’ `getWriteState().pendingCount` and warn the user if any queued changes remain: `kit.purge()` rejects their pending replies with `WRITES_PURGED` and deletes them. Purge cannot undo a native mutation already handed to Convex.

```ts
async function signOut() {
	await rememberLogoutCleanup(currentScope) // host-owned persistent cleanup intent
	await kit.purge() // await durable deletion while this viewer is still the current scope
	await kit.setScope(null)
	await forgetLogoutCleanup()
	await workosSignOut() // only now navigate away
}
```

Unloading the page before purge resolves gives no deletion guarantee; unload/beforeunload handlers cannot reliably finish IndexedDB work. A safe next-load fallback is to persist the explicit logout intent first, then, on startup, keep the kit at `scope: null` and do not mount scoped readers or request the initial scope. Read that intent and `await adapter.purge(logoutScope)` on the resolved adapter before allowing the first `setScope`; clear the intent only after deletion commits. Retry storage failures with an error UI while remaining pending. `rememberLogoutCleanup` / `forgetLogoutCleanup` are app helpers, not kit APIs; the intent records an explicit logout action, not a last-known viewer hint. This direct-adapter fallback assumes the app has closed all other sessions for that scope and serializes cleanup with new sign-ins: a delayed cleanup must never erase a newer sign-in's lifetime. Multi-tab apps should use the registry's epoch-fenced cleanup recipe below, check `superseded`, and resolve competing sign-ins before opening. After fresh authentication, `purgeOtherScopes({ keep: confirmedScope })` safely removes abandoned _other_ scopes; it deliberately preserves the confirmed scope, so it alone does not complete a pending same-scope logout purge. An intent that was never durably recorded cannot supply a next-load guarantee.

`identity` names only the token's viewer/organisation. A change requires a newly observed loading/unauthenticated state followed by authentication; a stale authenticated render cannot open it. With identity unchanged, changes to the full partition (for example, a query-derived grants revision) switch immediately without another token-confirmation cycle. Omit `identity` to retain rc.9’s scope-change reconfirmation: every string scope change requires it. Preserving a matching initial scope while loading is new. `identity` must include the organisation and change in the same render as `scope`. Same-viewer refresh that keeps Convex authenticated does not close the scope. A development warning after three seconds authenticated-but-waiting names the token-fetcher identity requirement. `KitScope` does not throw scope-open failures into render. It requests pending and calls `onError(cause)`; without a handler it logs in development. In production, a failed open without `onError` is silent and stays pending until a prop or authentication change; production apps should pass `onError` and provide a retry interaction.
**For a user or organisation change, the host must change the `fetchAccessToken` function identity returned by its auth adapter (or explicitly drive the provider through loading/unauthenticated).** Convex’s provider resets confirmation on those changes. If the function identity stays the same during an organisation switch, Convex may never emit loading: `KitScope` deliberately stays pending until a new confirmation cycle occurs. Stabilize the function within one identity and replace it when that identity/organisation changes. Do not call `useConvexAuth()` inside the provider’s own `useAuth` adapter: that hook runs outside the context it is creating. Set the kit to null before starting an in-page switch, even when using `KitScope`; the prop cannot detect an auth operation before the host tells it about the switch.

The router setup above is for the first scope on a fresh page. An in-page switch on the same client needs null first and Convex confirmation:

```ts
await kit.setScope(null)
await confirmConvexSession(session) // host helper using public setAuth/onChange
await kit.setScope(scopeFromSession(session))
```

A serializing loader such as TanStack Start `beforeLoad` cannot return a kit or collection. Resolving its server session alone is not Convex confirmation. If the partition includes roles, permissions or departments missing from the session user object, derive those parts from the same server-verified access-token claims that Convex receives. Decoding a token alone does not verify it. Discard obsolete loader/auth results so an older navigation cannot reopen its viewer.

Expo / non-React public `setAuth(fetchToken, onChange)`:

```ts
// fetchToken, confirmedViewerScope and reportScopeError are host-defined.
// Tie the callback's viewer to this auth attempt; ignore callbacks from superseded attempts.
async function beginSignIn() {
	await kit.setScope(null)
	client.setAuth(fetchToken, (isAuthenticated) => {
		void kit.setScope(isAuthenticated ? confirmedViewerScope() : null).catch(reportScopeError)
	})
}
// Before sign-out or switching user/organisation: await kit.setScope(null).
```

The host must also know the confirmed viewer/scope, not just a boolean. The kit cannot detect an in-progress user switch by itself: while setAuth is fetching a token, the SDK may still report the old identity as confirmed. **An ungated string scope can save the previous viewer's rows, clear its refusal or falsely retire a write.** A development-only warning catches identity-version disagreement already visible to the existing evidence rule; it warns once per client, does not throw, and cannot detect the token-fetch interval. There is no new private authentication-manager inspection or mutation patch.

```tsx
import { createKit } from 'cvx-kit/sync'
import { indexedDbAdapter } from 'cvx-kit/sync/browser'
import { useLiveQuery } from '@tanstack/react-db'
import { useSyncExternalStore } from 'react'

// Inside the router-context factory above; share these handles between screens.
const adapter = indexedDbAdapter() // lazy Promise; no top-level await required
const kit = createKit({ client, adapter, scope: null })
const contacts = kit.collection({
	id: 'contacts',
	query: api.contacts.list,
	args: { active: true },
	mutations: {
		archive: api.contacts.archive, // ordinary app mutation; live results update the collection
		rename: {
			mutation: api.contacts.rename,
			optimistic: (args, tx) =>
				tx.update(args.id, (d) => {
					d.name = args.name
				}),
		},
		remove: { mutation: api.contacts.remove, optimistic: (args, tx) => tx.delete(args.id) },
	},
	queries: { detail: api.contacts.get }, // typed client.query passthrough, no engine cache
})
function Contacts() {
	const { data = [] } = useLiveQuery((q) => q.from({ c: contacts }))
	const state = useSyncExternalStore(contacts.utils.subscribeState, contacts.utils.getState)
	const writes = useSyncExternalStore(contacts.utils.subscribeWrites, contacts.utils.getWriteState)
	return (
		<div>
			<span>
				{state.status} · {writes.pendingCount} pending writes
			</span>
			{data.map((c) => (
				<button
					key={contacts.utils.getRowKey(c)}
					onClick={() => contacts.mutations.rename({ id: c._id, name: 'New name' })}
				>
					{c.name}
				</button>
			))}
		</div>
	)
}
// After confirming the viewer on this client:
await kit.setScope(`${user.id}:${tenant.id}:${grantsVersion}`)
// Before starting logout or a viewer/organisation switch:
await kit.setScope(null)
// kit.close() ends the kit permanently; use purge separately for durable deletion.
```

`kitCollection({ id, client, query, scope, ... })` is the fixed-scope standalone form. Use `createKit` for `setScope`. It returns a real TanStack DB collection: use it directly in `useLiveQuery`, joins and `createLiveQueryCollection`. Install optional peers `@tanstack/db` and, for React, `@tanstack/react-db`. Use `KitScope` for React auth gating; data reads use ordinary TanStack live queries. Screens read this one local collection; saved rows appear first and Convex keeps it current. App mutations remain ordinary Convex mutations, built with the app's own auth, validation, commands, audit and triggers. No manifest or codegen is involved.

Queries may return an object, null, an array of objects, or a native Convex page. Source rows publish before readiness notifications, so a dependent live query does not render a ready empty frame before its initial rows. This is publication/readiness ordering, not a transaction across stores: an immediate synchronous read of kit state and a dependent query can observe different stages while that dependent query is still not ready. An actual empty server answer is still live and empty. Keys default to `_id`; provide `getKey` otherwise. Args and mutation results are inferred from their function references. Args may be a thunk: call `utils.refresh()` after changing them. A paginated query requires `pageSize`. A `loadMore()` already in flight during confirmed preparation may reject with `Collection scope changed`; retry it on the confirmed collection, since its requested depth is not guaranteed to carry over. Each `loadMore()` adds a live page using the preceding page's `continueCursor`, keeping that fixed page size even when the endpoint caps it. The collection concatenates loaded pages; `hasMore` follows the final page's `isDone`. Page subscriptions use Convex's cursor ranges and split signals so boundary inserts/removals do not create holes or duplicate rows. Saved snapshots include every loaded page. Restoration starts saved cursor/endCursor intervals in order with at most 16 awaiting their first fresh answer at once (answered pages remain subscribed), keeping the entire saved range historical until every interval, including split replacements, has a fresh answer; a rejected cursor resets to page one. A refresh requested during restoration shares this bounded work and waits for the entire range instead of opening another query set. An `InvalidCursor` reset immediately empties the invalid range, sets read state to `loading` with `hasMore: false`, and deletes that source's saved snapshot. `utils.awaitSync()` waits for the replacement first page; pending predictions rebase over that page when it arrives. TanStack's native `isReady()` remains its first-load lifecycle flag; use the kit read state for reset readiness. The loaded range is bounded by the smaller of `retention.maxEntryBytes` and `retention.maxBytes`: `loadMore()` rejects beyond that budget while keeping its previous range; live growth drops trailing pages to fit. A first page that alone exceeds the cap fails explicitly. Aggregate disk-entry/byte/TTL bounds still apply. Collection iteration follows TanStack key insertion order; use a live query's `orderBy` for display order. Declarations and scope opens leave unused collections idle. `useLiveQuery`/`subscribeChanges`, `preload()`, readiness reads such as `toArrayWhenReady()`, and kit `awaitSync()`/`refresh()` start sync; mutation predictions may also start the collections they need. Passive `size`, `get()` and `toArray` reads expose current rows without starting sync. After the last subscription leaves, TanStack DB releases the native subscription after `gcTime` (default five minutes); set per-collection `gcTime` to tune that retention. In the installed TanStack version, non-positive or non-finite values disable automatic GC. Pending optimistic writes retain the collections they need until presentation settles; GC starts after that retention and the last reader are gone. A later consumer can restart the same handle. Explicit `utils.release()` or scope close also releases resources. See collection identity and release below.

Keep a collection consumer above a Suspense boundary when it must subscribe while that boundary's child loads. In controlled same-component comparisons, both plain Convex hooks and a paginated collection consumed through `useLiveQuery` register the first page before a separately suspended or effect-loaded editor resolves; suspending the whole panel defers both. Creating the collection with `useMemo` does not itself start an unused subscription. Route arguments must already be available at the consumer's first render to join that initial batch.

Every server query error, plain or structured, immediately hides matching rows and predictions, denies the old SDK receipt, erases saved snapshots and writes a durable refusal marker. A refused answer never returns from historical storage on reload, a new kit or offline use. Structured errors with `.data` notify peers to hide and wait for recovery. The first plain failure of a cycle notifies peers to hide and immediately request their own fresh answer through the coalesced socket restart, at most once per announcement per client. A successful fresh answer restores that peer’s live rows; a failed answer refuses that peer in its own right. Repeated failures while locally refused do not reannounce or replace the cycle’s durable receipt, so they cannot repeatedly blank a successful peer.

**Shared-cache cycle rule:** each originating plain refusal keeps a durable per-origin receipt. Only that origin’s eligible post-refusal success releases its receipt. The shared refusal marker and snapshot-saving fence stay in place while any receipt remains. Successful peers can show fresh live rows but cannot save or restore historical rows during that interval. One shared snapshot cannot safely provide both a failing tab’s empty reload and a successful tab’s saved reload, so privacy takes precedence: all offline reloads remain empty. If a refusing origin closes before succeeding, its receipt is not adopted by a new client; historical caching stays fenced until scope cleanup. Fresh server answers can still display live rows. Purge/cleanup removes those receipts along with the scope’s payloads.

For a plain failure the kit requests up to three fresh answers, waiting 1 second, then 5 seconds, then 30 seconds after each preceding failure. An immediate peer recovery counts toward that client’s budget; repeated failures do not replenish it. After exhaustion there is no recurring query-retry timer. A browser `online` event, a transition to a visible document, or another disconnected-to-connected SDK transition can rearm the bounded burst, with a **minimum 60 seconds between automatic cycle starts**. Rapid visibility/online flapping inside that interval does nothing; expiry alone starts no timer or retry, so another natural signal is required. A reconnect already resubscribes and does not request an extra restart. Ordinary connection notifications and peer messages do not refill the budget. Structured errors disable automatic retries and lifecycle rearming; a later structured error stops remaining retries. Success, release, scope change and close cancel the old cycle. A later plain refusal after local success starts a new refusal cycle.

For a permanent query failure, throw a structured `ConvexError` (for example, `throw new ConvexError({ code: 'FORBIDDEN' })`). A plain `Error` is treated as potentially transient and can cost three shared-socket reconnects per automatic cycle.

There is no public dedicated query-retry method. `retryPersistence()` retries storage/queue/fence persistence, and `retryWrite()` retries mutations; neither is a query-retry button. A real socket reconnect obtains a fresh answer, subject to the normal evidence gates. See [plain-query isolation and natural recovery tests](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-plain-query-isolation.test.ts).

Native retries restart the shared socket, reauthenticate and resubscribe every active query because re-subscribing one deduplicated SDK query cannot force a new answer while another consumer retains it. Outstanding mutations retain the SDK's request IDs. Several refused queries on one client share each restart; concurrent restart requests are coalesced while that socket restart is in flight. The same connection carries non-kit subscriptions and in-flight mutations, so recovery affects the host’s whole Convex client. If socket stop fails, the kit still attempts restart unless the client has closed. Stop/restart failures surface as `KitState.error` with code `SOCKET_RESTART_FAILED` and read status `error`; a later successful restart clears that client diagnostic. This diagnostic does not clear a refusal or prove recovery. This adds server work during overload, and separate tabs each have their own bounded budget. Custom transports reopen the affected subscription and must deliver a genuinely new answer. No retry or peer notification alone reveals rows or clears a refusal.

## Adapters and saved rows

| Entry                  | Constructor                        | Runtime                                                                                                                   |
| ---------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `cvx-kit/sync`         | `memoryAdapter()` (default)        | Memory only; neither rows nor queued writes survive reload                                                                |
| `cvx-kit/sync/browser` | `await indexedDbAdapter(options?)` | IndexedDB, bounded operation deadlines, BroadcastChannel invalidation                                                     |
| `cvx-kit/sync/node`    | `nodeAdapter(path)`                | Node's `node:sqlite`; host filesystem permissions/encryption                                                              |
| `cvx-kit/sync/expo`    | `await expoAdapter(database)`      | Expo SQLite handle; tested through a multi-connection Node SQLite shim, not a device proof; host owns operation deadlines |
| `cvx-kit/sync/sqlite`  | `await sqliteAdapter(database)`    | Host async SQLite protocol; host owns operation deadlines                                                                 |
| `cvx-kit/sync/auto`    | `await autoAdapter(options?)`      | Platform-conditioned selection; a supplied database must be used or rejected                                              |

Browser bundles never import Node or Expo. Share one adapter per database. Adapters are host-owned: close them after closing their kits. `retention` sets TTL and entry/byte budgets; disk eviction leaves live rows and watches intact and suppresses rewriting the same evicted snapshot until the server result changes. `writes` sets queue `maxEntries` (default 1,000), `maxBytes` (4 MB) and retry delay. Bounds reject admission; inspect the mutation promise and write state. `checkPersistence`/`checkPersistenceReport` exercise driver contracts. Every driver call must settle, rejecting on its own deadline; core timeouts do not abandon potentially applied storage operations.

Saved data is historical, **not evidence of current authorisation**. Scope is a trusted host boundary, never a tenant/viewer value from an untrusted route. The host must change it when effective grants change. Historical rows can be visible until a fresh refusal arrives; a user whose grants were revoked while offline may see the previous scope's saved rows. Do not persist sensitive previews if that is unacceptable. A refusal fences scope + function name + canonical caller args, excluding pagination options; all shapes/collection ids for that call clear synchronously. Every server query error and its peer invalidation tombstone matching saved entries. This durable refusal survives collection release, scope switches, kit replacement, reload and peer notification. Plain failures also persist a per-origin cycle receipt; the conservative shared-cache rule above prevents a peer success from releasing an unresolved origin’s fence. The durable fence clears only after an eligible, identity-confirmed, authoritative server answer for that exact query arrives after the refusal and all plain-cycle origin receipts have been released; cached replay and optimistic overlays cannot clear it, even if the cached value satisfies the global identity check. A fresh answer with equal data can recover. Both Convex SDKs identify a new answer by a new remote-query-result wrapper for the exact function and full arguments, rather than by row equality or unrelated transitions. A surviving client remembers the denied wrapper across kits. A reopened scope also treats the SDK wrapper present at open as untrusted when a durable marker loads, even if a prior refusal receipt exists; a later wrapper is required. Same-scope preparation handoffs retain the original subscription-open boundary rather than treating an answer received during preparation as an old cache. For paginated queries every retained interval must obtain eligible evidence. Custom transports own this guarantee: after a refusal they must deliver only genuinely newer server answers through subscription callbacks or explicit refresh; they must not replay a pre-refusal cache as a success. A reopened durable refusal reports `error` with empty rows, rather than waiting in `loading`. Durable markers store the denied query identity, not the original server diagnostics; restored markers use code `QUERY_REFUSED` and a readable refusal message. `awaitSync()` rejects while refused; after eligible recovery a new call succeeds. Once a post-refusal answer durably lifts the fence, a recovery notification asks subscribed peers to obtain their own new answer; it never authorizes peer rows. Native clients reconnect their shared socket because the SDK deduplicates query subscriptions, even when a plain hook keeps a query cached. All native queries reauthenticate and resubscribe on that connection; refusal receipts remain fenced until local server evidence arrives. Custom transports are resubscribed and must honor the fresh-callback contract above. This does not detect an asynchronous auth change before the SDK applies the new credentials; the host must gate opening a viewer scope until authentication is confirmed. Every server query error hides the failing client’s matching query by default, including the kit's `UNAUTHENTICATED`, `NOT_FOUND`, arbitrary `ConvexError` data and plain handler errors. Every server query error creates the durable fence; `.data` controls peer recovery scheduling, not whether historical data is erased. Offline, transport, timeout and client-closed failures retain saved rows as `stale`; an error returned by the server is not treated as a transient network failure. A plain **server** internal error or overload therefore clears matching saved snapshots too, and its first announcement asks peers to obtain a fresh answer. `isRefusal` can exempt codes the app knows are transient. SDK closure is identified at the local client boundary, independently of server error text; a plain handler Error still clears rows. Set `isRefusal(error) => boolean | undefined` on `createKit` or `kitCollection` to override classification; `undefined` keeps the default. Returning `false` for a server failure allows saved data to remain visible and persisted even when that failure means the viewer lost access. A query refusal never holds delivery: the server independently authorises each mutation. The refused source stays cleared, predictions targeting it are silently skipped, and predictions using `tx.in` on other readable sources still apply. Only a session-level **mutation** refusal holds the scope: `UNAUTHENTICATED` by default. Configure `isSessionRefusal(error) => boolean | undefined` on `createKit` or `kitCollection` to classify app-specific session errors; `undefined` uses the default. `FORBIDDEN`, validation and business rejections fail only that write. Correct the session and explicitly resume after a session refusal, or purge on logout. On upgrade, only a positively tagged query hold is cleared automatically. An untagged rc.8 hold stays held and appears as `holdCause: 'legacy'` in write state, because it may have come from a mutation refusal or a manual decision. After confirming the session, an upgrading app may call `resumeWrites()` once to release it. Tagged mutation, manual and retired-scope holds also require their explicit recovery action. Durable marking/removal errors surface as `persistenceError`; retry them. If storage cannot record the tombstone, a later process cannot know: the host must stop using/erase that store before another session restores it. Optimistic rows are never saved as authoritative snapshots.

**Cross-tab privacy boundary:** plain `Error` includes unstructured authorization failures. Every server query error therefore erases saved rows and fences restoration. Successful peers may display their own post-refusal live answers, but an unresolved origin receipt prevents historical caching for all clients sharing that query. A closed refusing origin leaves that conservative cache fence in place until scope cleanup. Structured `ConvexError` is the recommended form for permanent failures because it avoids the plain-error reconnect burst. Hosts must still enforce their offline saved-data policy before any refusal has arrived.

| Read status        | Meaning                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `loading`          | No usable answer; never exposes saved rows in this state                                   |
| `historical`       | Saved rows; current authorisation and freshness unconfirmed                                |
| `live`             | Authoritative result received while connected                                              |
| `stale`            | Last rows retained after disconnect; native SDK resync marks an unchanged range live again |
| `error` / `closed` | Read failure / closed scope; refusal and scope teardown clear rows                         |

`getState()` and `getWriteState()` return stable snapshots with matching subscriptions. The utils are function-valued properties: pass `utils.subscribeState` / `utils.getState` directly to `useSyncExternalStore` without binding. Read state changes alongside collection publication. `persistenceError` is separate from network/read errors.

## Apps with record-level permissions

A kit collection keeps a copy of a query's rows on the device. Four facts decide whether that fits data that is protected record by record:

- **Saved rows show before the server answers.** On open, the collection shows the rows saved on this device with read status `historical`. A fresh server answer replaces them. Offline, they stay on screen until the device reconnects.
- **The server's answer decides what stays.** A row the server no longer returns disappears when that answer arrives. When the server refuses the query (by default, any server query error), the kit hides the query's rows and erases its saved snapshot.
- **Saved rows stay on the device** until a refusal, `kit.purge()` or scope retirement removes them, or retention drops them (by default 7 days after last use, or when the `retention` budget is full). `setScope(null)`, sign-out, `utils.release()` and `kit.close()` do not erase them.
- **The scope is the only boundary between viewers.** Saved rows are stored per scope, and the kit cannot tell by itself that the viewer or organisation changed. The host must change the scope when either changes, and when the effective grants change if rows depend on them.

Data that fits: lists the viewer keeps access to while the scope stays the same, such as the records every member of the organisation can read, or the viewer's own records. If one of them drops out of the list, it disappears at the next server answer.

Data that does not fit: records whose access can be revoked one at a time (a shared document, a per-record access list), where even a brief stale view is unacceptable. After such a revocation, a fresh page load shows the saved copy until the server answers, and an offline device keeps showing it until it reconnects. Read these records with plain Convex hooks (`useQuery`, or `usePaginatedList` from `cvx-kit/react` for a kit-engine paginated query), which keep nothing on the device.

Exits that must purge:

- **Sign-out:** `await kit.purge()` while the departing viewer's scope is still current, then `await kit.setScope(null)`. See the sign-out recipe in [Confirm the viewer](#confirm-the-viewer-before-opening-a-scope); it also covers a page unload before the purge finishes (`adapter.purge(scope)` on the next start).
- **Organisation switch:** the same order, `await kit.purge()` then `await kit.setScope(null)`, then confirm the new viewer and open the new scope. `setScope` alone leaves the old organisation's saved rows on the device. With `openedScopeRegistry`, `await device.purgeOtherScopes({ keep: confirmedScope })` in the confirmed `beforeScope` removes every other scope instead (see [ordered scope cleanup](#storage-readiness-and-ordered-scope-cleanup)).
- With `lastKnownScope`, also call its `clear()` on both exits.

`kit.purge()` deletes queued writes too, and their callers reject with `WRITES_PURGED`. Check `getWriteState().pendingCount` first and warn the user.

The benefit is that first rows can arrive sooner, mainly on slow links. In the browser measurements above, saved rows appeared about 40 ms before plain hooks' rows at a 50 ms round trip and about 85 ms before at 80 ms, and not earlier at 20 ms. With a backend that answers at once, live rows arrived about 31 ms later than with plain hooks.

## Storage readiness and ordered scope cleanup

`adapter` accepts a concrete adapter or a Promise. `openedScopeRegistry({ adapter, deployment })` accepts either too: its `adapter` stays concrete for concrete inputs and is Promise-compatible for promised inputs, so registry users need no top-level await. `indexedDbAdapter()` is lazy: calling it in a module or during server rendering does not access IndexedDB. Collection use (or explicit scope/storage lifecycle work) starts initialization. Declaring and closing an unused kit leaves its supplied storage and channel untouched. Saved rows can render as soon as the adapter resolves; they do not wait for Convex authentication on the fresh-load path above.

A storage-format upgrade stops older tabs from syncing until they reload. This release upgrades the IndexedDB schema while preserving queued commands; old prerelease tabs close their connections and report stale rows / `storageUnavailable`. An older-build tab can keep displaying its last rows while every save is fenced until reload. Surface `getWriteState().storageUnavailable` in the app with a reload action; visible rows do not mean saving is available. Reload all tabs after upgrading. An rc.21-or-earlier tab cannot erase saved rows or queued writes once this store is upgraded; sign-out cleanup must run in a current-version tab. Do not report successful device erasure from an old tab. SQLite upgrades preserve queue tables under protocol-specific names and fence legacy readers with incompatible read-only views; restart older Node or Expo workers before using that store again. Adapters check the storage protocol on open and inside every ordinary storage transaction; a protocol newer than the adapter understands fails closed with `STORAGE_UNAVAILABLE` rather than reading, deleting or resending commands. Expo uses the async SQLite adapter and the same checks; the host still owns connection shutdown and transaction deadlines.

Privacy cleanup is the exception: if a built-in adapter finds a higher, missing or malformed protocol, `purgeOtherScopes`, scope retirement and `kit.purge()` erase the **whole backing store**, including every kept scope, without decoding its records. IndexedDB rechecks the protocol inside an exclusive versionchange transaction and deletes every object store only if it is still unknown. This fences open tabs and leaves an empty database at a higher version; a fresh adapter rebuilds it in another exclusive upgrade. If the marker became compatible, the erasure upgrade aborts without changing data or version, and the standalone helper returns `undefined`. Kit/registry cleanup reports `STORAGE_UNAVAILABLE` with reason `versionchange`, `storageCompatible: true` and `storageErased: false`: create a fresh adapter and lifecycle, then retry ordinary scoped cleanup. Old rejected opening/marking promises and fenced bindings are not reused. SQLite rechecks and drops kit tables and views in one exclusive transaction while preserving unrelated host tables. Successful cleanup returns `{ code: 'STORAGE_ERASED', storageErased: true }` (alongside the usual cleanup receipt fields where applicable). Check this receipt and reopen storage before opening the next viewer. A blocked IndexedDB erasure reports `StorageErasurePendingError` (`code: STORAGE_ERASURE_PENDING`, exported from `cvx-kit/sync/browser`): await its `completion` promise for the eventual decision. `STORAGE_ERASED` means the whole store was erased; `undefined` means it became compatible and must receive ordinary scoped cleanup instead. The pending request rechecks the marker when it eventually obtains exclusivity, so it cannot erase a store that became compatible while blocked. Other failures still reject with a typed storage error. Do not treat pending or failed cleanup as completed. Ordinary adapter `purge(scope)`, recovery, conformance checks, reads, writes and delivery never request a whole-store wipe and continue to refuse incompatible protocols. Lazy IndexedDB/SQLite openers retain the erasure capability even if ordinary opening rejects, so pass the original opener (or its registry adapter) to the kit. A synchronous Node opener can throw before a kit exists: catch that storage error and call `await eraseNodeStorage(path)` from `cvx-kit/sync/node` for explicit sign-out cleanup. Standalone `eraseIndexedDbStorage(options)` (`cvx-kit/sync/browser`) and `eraseSQLiteStorage(database)` (`cvx-kit/sync/sqlite`, also re-exported by `cvx-kit/sync/expo`) provide the same mismatch-only cleanup without opening an ordinary adapter. SQL connections capture a durable storage-incarnation token, so old handles remain fenced after erasure and recreation.

IndexedDB `versionchange` and unexpected `close` events proactively notify mounted registry sessions through `KitScope`’s `onError`, even without a write. The last rows remain readable as `stale` and `storageUnavailable` is true. A write against that replaced binding rejects with `ScopeRetiredError` (`code: "SCOPE_RETIRED"`, `storageReplaced: true`); it is not admitted or replayed automatically. After the host retries the scope open, it can explicitly resubmit that rejected write. Browsers that supply no connection event can only be detected at the next persistence operation. After IndexedDB deletion or a version change, the next fresh operation opens the database again. Compatible higher versions retain their data; an incompatible schema rejects with an `unsupported` persistence error. Failed transactions are never automatically replayed. Registry-bound sessions fail closed with `ScopeRetiredError` if their IndexedDB connection is replaced: a recreated database can reuse an integer epoch, so an old binding must not acquire authority over it. On the same kit, call `await device.activate(scope)` and then `await kit.setScope(scope)` to open a new binding; the outgoing binding stays permanently fenced and none of its work moves across scopes. Alternatively, put confirmed cleanup and `device.activate(scope)` in `beforeScope`: a same-scope `setScope(scope)` after retirement re-runs that callback for the replacement session. Ordinary retryable storage failures still have to be repaired in their own outgoing scope. Registry-free sessions retain automatic recovery. If deletion removed server-ledger metadata, the next atomic queue operation allocates a new client ID with sequence 1. Existing queued envelopes keep their original IDs/sequences; the kit never resets the sequence of an existing client ID. `kit.setScope(...)` verifies the scope's storage before resolving; a failed scope change stays fenced and empty, while a retryable same-scope verification failure keeps live rows readable, sets `storageUnavailable: true` and rejects writes. A peer purge retires the session and hides its rows. A detected storage connection replacement permanently fences the old session, refuses writes with `storageUnavailable: true`, and keeps the last rows readable as `stale` until reopening replaces them; neither case disposes dependent live queries. A later call can retry. `utils.retryPersistence()` retries durability work. `utils.getWriteState().storageUnavailable` tells a screen that storage failure is refusing writes; `persistenceError` provides the cause. Explicit adapter close and an operation with an uncertain timeout remain terminal.

Mounted `KitScope` also reports terminal retirement through its latest `onError` handler, once for that session. It does not automatically reactivate a scope another tab purged: show a retry action calling `kit.setScope(scope)` after resolving the identity/conflict; put activation in `beforeScope` as below. Storage replacement keeps stale rows readable only while the kit stays in that same scope. Sign-out, a genuine scope change or `kit.purge()` immediately clears retained rows and dependent live queries even when its subscription has already stopped. Deleting the whole database is classified as storage replacement, not secure sign-out: the host must also clear the live kit with `setScope(null)` or close it. An inline `onError` is safe and does not reopen the scope on every render. Without `onError`, retirement is logged in development and silent in production; production apps should pass it.

`KitScope` defers unmount cleanup by one microtask. A same-kit, same-identity, same-scope remount before that microtask reuses the current open without closing it, including StrictMode effect replay. Matching mounted drivers on one kit share one open; unmounting one leaves the others active. Only the last owner enters pending on the next microtask. Conflicting identity/scope owners fail closed, request pending, and report to every owner through `onError` (with a development warning); resolve the conflict before opening again. A real last-owner unmount enters pending on the next microtask; a different identity requests pending immediately and still needs fresh Convex confirmation.

For cleanup that must finish before opening, supply `beforeScope`. It runs before touching the opened session’s adapter/channel or publishing its rows; pending never calls it. A rejection prevents the open and can be retried with `setScope`. `KitScope` retries when its scope/identity props or auth state change, not on a timer. After a failed open, use `onError` to show a retry action that calls `kit.setScope(confirmedScope)`; with activation in `beforeScope`, that action reopens the same kit without a reload. `utils.retryPersistence()` alone cannot revive a terminal binding. The callback must not call kit lifecycle methods: synchronous reentrant calls reject. Outside calls may supersede preparation, including `purge()`; an asynchronous callback must not call lifecycle methods because it can await its own preparation. Outside same-scope requests join the pending switch promise; an asynchronous callback must not await that same promise, which would wait on itself. An outside scope switch or close supersedes pending preparation without waiting, ignores its eventual result, and never opens that cancelled scope. The second argument is `{ confirmed: boolean }`: it is false for the fresh initial saved-row path and whenever native SDK confirmation is missing; custom transports retain host-owned confirmation semantics. This is an observable confirmation signal, not proof that the scope matches the token or that an asynchronous token fetch finished. Never run destructive cleanup when it is false. Any session opened with `confirmed: false` gets exactly one further call with `confirmed: true` before persistence and delivery are enabled, including sessions opened by `setScope`, a remount, or retirement recovery. On a never-connected native client with zero identity versions and no remote results, reopening a scope can still show its own saved rows as historical; new writes remain refused until confirmation. Once the client has connected, scope changes retain the strict viewer gate. Every open path refuses new mutations promptly until the SDK confirms that viewer; refused attempts leave no outbox record. A previously confirmed viewer may still queue writes offline, provided its applied identity has not changed. During that confirmed preparation, the subscription and provisional saved rows, including queued predictions, stay visible and non-live while that same-scope preparation runs. The live projection attaches after preparation without an intermediate empty state. A rejection at that second call hides the rows and fences the scope. Pass the callback’s scope as `keep` so cleanup cannot delete the scope being confirmed.

```ts
const device = openedScopeRegistry({
	deployment: client.url,
	adapter: indexedDbAdapter({ name: 'application-sync' }),
})
const kit = createKit({
	client,
	adapter: device.adapter,
	scope: initialScope, // null, or the trusted server-session scope on a fresh page
	async beforeScope(confirmedScope, { confirmed }) {
		if (!confirmed) return // saved-row preview; cleanup runs again on confirmation
		const receipt = await device.purgeOtherScopes({ keep: confirmedScope })
		if (receipt.superseded.length)
			throw new Error('Another tab signed in as a different viewer; resolve sign-in')
		await device.activate(confirmedScope)
	},
})
// KitScope or a host-confirmed setScope now awaits this cleanup before opening.
```

Reuse the registry across sign-ins and grants changes. `activate(scope)` explicitly starts a fresh lifetime after retirement, with empty saved rows and a new epoch; A → B → A works with this recipe. Retired sessions stay fenced, including late writes after reactivation. An initially retired scope stays empty and cannot save or deliver, but keeps its authentication observers. Confirmed `beforeScope` can activate a new lifetime and reopen it automatically, without `onError` or a manual retry. If confirmed preparation finishes without activating it, opening fails with one `ScopeRetiredError` report per mounted `KitScope` owner. Retirement of an already-open lifetime remains terminal. Do not delete a superseding tab’s scope to retry a conflict. Destructive cleanup is skipped during the initial preview, so it does not delay saved rows.

## Save on this device without waiting for the server

An optimistic row appears synchronously; it is not yet proof of durable storage. The main mutation promise resolves on server confirmation and stays pending offline. `.stored` resolves when the command's local admission transaction commits. For an online form, await the main promise (normally one server round trip) before closing: a server refusal can arrive after `.stored`, and the user should keep their typed input. For an offline/queued write, close after `.stored` and show “Saved on this device, not sent yet.”

```ts
const reply = save(input) // wrapper may return a kit reply or a plain Convex promise
try {
	if (!contacts.utils.getWriteState().canDeliver && 'stored' in reply) {
		void reply.catch(showDeliveryError) // includes a later server refusal
		await reply.stored
		showSavedOnDevice() // not sent yet
	} else await reply // online or plain Convex fallback: retain input on refusal
	closeForm()
} catch (error) {
	showSaveError(error)
}
```

Use `getWriteState()` / `subscribeWrites()` to keep the unsent indicator current (`pending.some(write => write.status === 'queued')`). Use `pauseReason === 'offline'` for an offline banner. Before the first connection attempt completes, `online` is false but `pauseReason` is `confirming`; a lost or failed connection reports `offline`. Use `pauseReason` to explain other delivery pauses. A pending native mutation alone does not change `canDeliver`. Sampling `canDeliver` chooses the form's completion policy, not a connectivity guarantee: a write can go offline while its main promise is pending. A queued write is not a server-confirmed save.

During confirmed preparation for the current scope, mutations wait in memory and predict only while that scope may display rows. An initially retired or hidden scope shows no prediction until confirmed activation produces an active lifetime. After the hook succeeds and the active lifetime is verified, admission commits in that lifetime and `.stored` resolves. Nothing is saved in the outgoing or retired lifetime. The main promise waits for delivery. A rejected preparation rolls back the prediction and rejects both promises. The public `pending` list and `pendingCount` cover commands entering or already in the durable outbox; they exclude memory-held preparation requests, even when a prediction is visible. Track the returned promise in the form while it waits for `.stored`; do not use `pendingCount` as the count of all unsaved edits. Reloading while a request is still held in memory loses that write. Before storing begins, closing or releasing its collection, or switching scope, rejects both promises promptly even if the hook never settles.

Before storing begins, each memory-held request retains the scope, session generation and applied identity captured at the mutation call, including before the engine loads: an identity replacement while held rejects it with `VIEWER_UNCONFIRMED` (re-applying the same token, or a JWT whose payload is equal once `iat`, `exp`, `nbf`, `jti` and the OIDC bindings `at_hash`, `c_hash` and `nonce` are removed, as a second `setAuth` or an SDK token refresh does, is not a replacement; any other claim change, such as `org_id`, `org_role` or `sid` on an organisation switch, is a replacement. A payload that is not strict UTF-8, or holds a number literal that does not round-trip through a double (an integer above 2^53, `1e400`, `-0`), is always a replacement. If your provider's refreshed token changes any other claim, such as `auth_time`, every refresh counts as a new viewer, so a write made during that round trip is rejected `VIEWER_UNCONFIRMED`; retry it, or await confirmation before writing. A write admitted under a re-applied token stays in the scope's stored queue and is sent under the next viewer the server confirms in that scope, which may not be that token if the server rejects it. This is why the host must change the scope when the viewer or organisation changes), and a request issued before any identity may adopt only the first identity applied in that session. If storing has already begun when the scope switches, it finishes under the scope in which the write was issued; the caller stays pending and delivery resumes when that scope returns. After `.stored` resolves the record belongs to its trusted host scope, survives later sign-ins and SDK identity versions, and is adopted and delivered when that scope reopens with a confirmed viewer; explicit purge or retirement still removes it under their documented rules.

Local admission errors have stable `code` values: `KIT_SCOPE_UNAVAILABLE` for a closed kit or a switch to another scope, `VIEWER_UNCONFIRMED` for a null scope or an applied but unconfirmed identity, and `SCOPE_PREPARATION_FAILED` for a rejected host opening hook. Cancelling a memory-held request by a scope change uses `SCOPE_RETIRED`; kit close and collection close/release use `KIT_SCOPE_UNAVAILABLE`. Retirement retains `SCOPE_RETIRED`. Handle these codes rather than matching error messages.

`.stored` rejects on storage failure, hold or queue-bounds refusal, unconfirmed-viewer refusal outside the permitted initial preview, or purge before admission commits. Other local admission refusals/cancellations also reject it. These admission failures reject the main promise too: if the app already handles that promise, it does not need a second handler merely to report the same failure. Both original promises have internal rejection observers, so ignoring `.stored` does not itself cause an unhandled rejection, even if the main promise is also ignored. If the UI uses `.stored` as its completion path, handle its rejection there so a local failure cannot close the form as saved; still report later server failures through the main promise or write state. Promises created by app chains/wrappers need normal rejection handling.

Keep the original returned promise to access `.stored`: `.then()`, `.catch()` and an `async` wrapper return ordinary promises and drop that property. A wrapper that can fall back to a plain Convex mutation should preserve the return type `DeliveryReply<T> | Promise<T>` and check `'stored' in reply`, as above. `.stored` confirms this command's admission, not snapshot persistence or retention after an explicit purge. Purge after commit does not undo the resolved receipt. Memory adapters retain admitted work only for their in-process lifetime.

Screens that must work on an offline load need their inputs in kit collections too, including dependencies such as permissions used to enable a form. A plain Convex hook has no saved value offline; saving the form's output alone cannot make that screen usable before reconnecting. Saved permissions are historical and do not replace server authorization.

## Predictions and delivery

`optimistic(args, tx)` is a synchronous, deterministic, side-effect-free prediction. It edits plain row drafts: `insert`, `update`, `delete`; `tx.in(otherKitCollection)` explicitly edits another collection in the same session. Failed writes roll back only their own effects. Surviving operations rebase in original issue order; confirmation retains the proposal until authoritative refresh, avoiding a temporary return to old rows. These internals use pinned TanStack transaction/publication hooks. On restart, the engine rebuilds registered predictions from durable `queued`, `sent` and `uncertain` records over saved rows before publishing those rows, including `tx.in(...)` targets. Declare mutation-producing collections before subscribing to saved views, including producers that use `tx.in(...)` on a read-only target. Saved publication waits for outbox preparation when the session has a registered prediction callback and the outbox is not yet loaded, or contains an unsettled record for a mutation with a registered callback. With no registered callbacks, or with a loaded outbox containing no such records, saved rows do not wait. A producer declared later rebuilds its queued predictions over visible rows, offline too, even without its own saved snapshot. That change appears a moment later; late declaration cannot make the first notification atomic retroactively. If a registered cross-collection target has no saved rows (for example after eviction), its missing base cannot block another usable snapshot: the prediction is skipped and reported in `predictionErrors`; the command remains queued for the server. Nothing is replayed across scopes. The disk snapshot remains authoritative-only: predicted values live in the reconstructed layer. No mapping from raw `collection.insert/update/delete` to app commands is inferred: call the named `collection.mutations` methods.

For inserts prefer an app-chosen stable client key passed in the mutation args and stored by the server; the prediction must use that key. `tx.localId()` is a stable per-write temporary id for presentation. If the server returns the real id as a string, `utils.getRowKey` keeps the renderer's temporary key stable through confirmation. A server-generated id alone cannot prove that an interrupted insert landed: supply `landed(args, freshRows)` or use the optional server ledger below. Cross-query membership, sorting, relations and domain rules are the app's prediction responsibility. A wrong prediction is replaced by the server's answer.

Every declared mutation queues by default. A record is saved as `queued` before send, then saved as `sent` before being handed to Convex. The live Convex client owns retries of that same native call; the engine does not issue a second call while it is in flight. The write promise reports its native server result or rejection; durable acknowledgement is repaired separately, and `confirming` can remain visible until refresh succeeds. It stays pending offline. The returned `DeliveryReply<T>` also exposes `stored: Promise<void>`, which resolves only after the admission transaction commits. It rejects if admission fails or is cancelled, independently of the server result. A later server rejection or terminal close does not undo a successful admission receipt. A missing refresh never silently drops a proposal. Purge, close and session-level mutation refusal synchronously fence new native handoffs, including writes awaiting admission, a claim or a fresh check. Close may finish saving an already accepted queued record for the next session. Discard cancels its local caller with an error and interrupts the runner's wait, so a never-settling abandoned call does not block subsequent delivery or flush. The abandoned SDK promise remains observed until it settles. An already handed-off native call cannot be undone; purge/discard suppress its later acknowledgement and prediction publication in this session. A terminal rejection of the current native attempt removes the proposal and is recorded with original args; kit predictions never enter snapshot storage; native SDK overlays have the overlap limits below.

| Mode                            | Restart of `queued`                          | Restart of `sent`                                                                                                                                                                | Cost / limit                                                                                                                                                                                                                         |
| ------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Default, client delivery ledger | Send in order: it was never handed to Convex | Read server evidence under the rule below; apply prediction as a no-op check, or call `landed`. Landed: retire; absent or unknown: hold and report, regardless of owner lifetime | No server additions. An in-flight write at crash/reload needs the app’s decision unless fresh evidence proves it landed. Explicit retry can duplicate an accepted request that commits later; no automatic replay of ambiguous sends |
| `serverLedger: true` on the kit | Resend with persistent clientId/sequence     | Resend in order with the same envelope; server skips applied sequences                                                                                                           | Exactly once within ledger retention, including increments/side effects in the Convex transaction; one indexed read + one write per new mutation, one row per device/scope/subject                                                   |

Landed checks use SDK server evidence under the read-evidence rule below, never device-restored rows. A live session remembers a durable `sent` marker that it has not handed to Convex: going offline or holding the queue at that boundary resumes automatically. After a crash that local knowledge is lost and the marker is conservatively ambiguous. Without prediction/`landed`, `onUncertain(write)` may return `retry` or `discard`; default holds the record in `getWriteState().pending` with `status: 'uncertain'` (there is no separate uncertain list). The host can later call `retryWrite(id)` or `discardWrite(id)`. Related means intersecting declared collection targets; related later records wait, disjoint collections continue. Undeclared effects cannot establish a dependency. Queue order is the adapter's admission order, predictions use session issue order. Recovered fallback writes cannot recover an original return value, only their effect; the old caller disappeared on reload. Do not change an alias's operation while old records remain: no server fingerprint can validate an arbitrary ordinary mutation definition. Migrate/purge incompatible queues on deployment. Records loaded at session startup bypass a previous session’s claim immediately: queued writes can send, ledger writes resend their envelope, and fallback sent writes run their safe fresh-evidence check without a lease delay. Ordinary contention with an active peer uses a 5-second claim renewed every 1.5 seconds. Lease expiry never proves death; neither an initial takeover nor an expired claim authorizes replay of a fallback sent write. Any claimed `sent` record without a native call known to this session is reconciled from its current durable state. A positive landed check drops it. An absent or unknown effect always becomes uncertain; neither lease expiry nor client death authorizes replay. Each recovery decision revalidates the durable claim and original sender before changing the record. An explicit retry is a host-authorized new attempt. Server-ledger mode enforces scope-wide FIFO, including across collections and peer sessions; every unresolved predecessor (including uncertain, held and undeclared writes) waits rather than sending a later sequence. Explicit discard permanently retires that sequence; the server permits the resulting gap. Discard cannot cancel a native call already sent: if a later sequence reaches the server first, an earlier discarded call is skipped by the high-water mark. Register all of the kit's mutation collections when resuming its queue. Fallback mode permits disjoint targets to pass an uncertain record.

Use kit `optimistic` callbacks for queries read by a kit collection. Native `useMutation(...).withOptimisticUpdate` calls on **other queries** work unchanged on the same Convex client. The kit does not replace or reject the app's mutation method. If a native optimistic update writes to a query the kit also reads, the SDK exposes that overlay to the kit as if it were a server value: it can briefly appear in the collection. There is no public server-only view. Avoid that overlap by moving that query's predictions to the kit as its screen migrates; a second client is not required.

Display and authoritative evidence have different gates. In a replacement scope, native rows may publish when the socket is connected, resync is complete, and the server has confirmed the current identity; the query must hold a value. Native optimistic overlays remain visible in every scope, and an in-flight mutation does not delay peer updates, first subscription rows or kit predictions. Such a display value does not authorize persistence, refusal acknowledgement, write hand-off or interrupted-write retirement: those retain the full evidence rule below. A source with an existing refusal remains fenced until full evidence can acknowledge it.

For native SDK clients, a subscription value counts as server evidence only when the socket is connected, the SDK has finished resyncing after reconnect, the server's applied identity version matches the client's current identity version, no native mutation is in flight, and that query has a server result (not merely an optimistic value). The kit checks this same rule for snapshot persistence, refusal acknowledgement and positive interrupted-write landed evidence. A prewarmed cache value qualifies when these conditions hold: it need not change or arrive after refresh starts. Once new credentials advance the SDK identity version, cached rows cannot provide evidence until the server confirms that version in a transition. During an asynchronous `setAuth` token fetch the SDK can still expose the previous identity as confirmed, so identity equality alone cannot make an ungated viewer switch safe. The kit rechecks on every transition and connection-state change, including unchanged results. Native callbacks are evaluated after synchronous SDK dispatch so optimism cannot pass before the mutation counter increments. Settled values are then saved even when the query value did not change.

The kit reads the installed SDK's runtime evidence fields through `ConvexReactClient.sync` / `ConvexClient.client`; it does not poll or patch them. If a client with `close` lacks these supported internals or a usable in-flight signal, it fails closed: replacement scopes cannot publish native cached rows, no snapshot is saved, no refusal is acknowledged and no foreign write is retired from that evidence. One-shot reads and `utils.refresh()` promptly reject with `LocalClientError` saying the installed Convex SDK is unsupported for fresh reads. Custom transports without `close` keep their explicit host-owned query/evidence semantics; the kit cannot infer identity confirmation for them.

The only app-client method the kit wraps is `close`, to dispose subscriptions and cancel reads the SDK would otherwise abandon. It forwards the actual receiver (`this`), arguments, exact return value, native exceptions and every repeated call; cleanup and failure delivery happen once. **Close wins over every pending read and tentative callback**, even if a server transition was received just before close but its queued delivery has not run. Query, mutation and connection methods remain untouched.

`utils.refresh()` and interrupted-write landed checks share the SDK's live query subscription; the WebSocket client has no uncached-read operation. Eligible cached values have Convex's normal live-subscription latency: newer data or a refusal can still be in transit, and identical ref/args share one subscription. No forced uncached round trip or timeout is promised. Disconnected, not-yet-resynced or identity-unconfirmed reads wait for the evidence rule to hold or owner cancellation. A later QueryFailed still clears its source through the live subscription independently of any one-shot. Stale negative or absent/unknown effects only hold a write uncertain and never authorize replay.

One-shot reads belong to their collection lifetime. Release/close, session purge/retirement and a newer read cancel an unanswered read, release its subscription once, and reject locally; cancellation is not a server refusal and cannot erase saved rows. Closing the shared Convex client remains a fallback cancellation source. Custom transports providing `query` are responsible for that operation's server-evidence semantics.

All four adapters follow the same recovery rule. Memory queues do not survive process exit; IndexedDB, Node and Expo persist queued and sent records across restart. No adapter infers server completion from a process, tab, lock or timer. Queued writes resume automatically; interrupted sent writes need positive fresh evidence or an explicit host decision. Prefer `serverLedger: true` for apps that want automatic recovery, including increments and side effects.

For example, wire `onUncertain` to a “Not confirmed, retry?” prompt. Return `'retry'` only after the user accepts the possible duplicate, `'discard'` to stop tracking it, or no decision to keep it visible. A later UI can call `retryWrite(write.id)` / `discardWrite(write.id)`. Discard cannot undo a server call already accepted. A prediction no-op or `landed: true` can retire it automatically; `landed: false` cannot authorize replay.

| Operation            | Waits for / outcome                                                                                                                  | Next action on rejection                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `mutation.stored`    | Durable admission transaction committed; server may not have received the command                                                    | Handle local storage/admission failure; do not claim saved on this device                  |
| Mutation promise     | Native result/rejection after admission; durable ack repair and refresh may still be pending                                         | Inspect failed/uncertain/error state; fix storage or explicitly decide uncertainty         |
| `flushWrites()`      | Current admission/drain and confirming refresh while online; offline returns after admission; held/uncertain work remains observable | Restore connectivity/storage, resume or decide uncertain records; no blanket success claim |
| `awaitSync()`        | First authoritative subscription answer and session durability work                                                                  | Handle refusal/network error; `retryPersistence()` for storage failures                    |
| `retryPersistence()` | Marker loading, outstanding invalidation/grant work and queue retry                                                                  | Correct the adapter; retry; errors clear after durable success                             |
| `purge()`            | Synchronous local clear, durable scope tombstone, rows/outbox deletion                                                               | Keep the scope unavailable until retry succeeds or host erases storage                     |
| `close()`            | Stop watches/predictions and await outstanding durability ledger work; queued records survive                                        | Recover storage and retry; a driver call that never settles blocks it                      |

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
	handler: async (ctx, args) => {
		await ctx.db.patch(args.id, { name: args.name })
		return args.id
	},
})
// Client: createKit({ client, adapter, scope, serverLedger: true })
```

`sync_engine` is the closest legal name: Convex reserves leading-underscore table names, including `__sync_engine`. One exported constant owns the name. `syncEngineArgs` composes the optional `_sync` validator; `applySyncEngine(ctx, args._sync, () => handler(), { args })` is the direct helper if a wrapper does not fit. A call without `_sync` behaves as before. Auth customisations still run; the authenticated `identity.subject` comes from the server, never args. Random clientId is generated per adapter/device/scope; subject + clientId is the indexed key. No tenant column is required for deduplication: tenant isolation remains in the app's ordinary handler and the client scope. Multiple issuers must make subjects unique (or use separate deployments). No public engine query or cleanup endpoint is supplied.

Sequences must be positive safe integers. `seq <= lastSeq` skips and throws `ConvexError({ _sync: 'already-applied', clientId, seq, ...retainedResult })` (the own `result` field is omitted when unavailable), leaving the app's declared return validator and result type unchanged. The kit client recognizes the matching marker only in server-ledger mode and acknowledges the durable write. A live caller with its own successful native result receives that result; when the original result is unavailable it receives an explicit result-unavailable retirement error, never a fabricated app result. Result-key extraction and `confirmed` callbacks are skipped when the result is unavailable; affected collections still refresh and their overlays retire. A direct non-kit caller sees the protocol error. The `_sync: 'already-applied'` error shape is reserved for this protocol: app handlers must not throw it themselves. Larger sequences run and advance atomically; gaps are allowed because failed/rejected Convex transactions cannot advance the row. A client can skip its own future work by jumping ahead, but cannot update another subject's row. This is a delivery high-water mark with a bounded replay-result history, not a business authorisation mechanism. It covers transactional Convex effects, not an action/external service outside the transaction. Use it on **every** declared mutation when enabling the mode. Do not share the clientId across simultaneous engines or incompatible scopes.

The wrapper accepts plain Convex mutation builders, kit custom/auth builders and `createEffectAuthFunctions` builders, preserving auth context, made args, extra options and Effect services. Args may be a field map, `k.strictObject(...)` / `k.object(...)`, or native `v.object(...)`; app returns stay unchanged.

For a kit schema, use the boundary form and register it in the same relations as every other table:

```ts
import { syncEngineKTable, syncEngineMutation, syncEngineRules } from 'cvx-kit/sync/server'
const ledger = syncEngineKTable({ fields: { tenant: k.string(), organizationId: k.string() } })
const relations = defineRelations({ contacts, sync_engine: ledger }, (r) => ({/* app relations */}))
const schema = defineSchema({ contacts: contacts.table, sync_engine: ledger.table })
const querying = createQueryEngine({ schema, relations, cursor })
// In the app auth config, compose the shipped own-row policy with its other policies:
// security.rules: bundle => syncEngineRules(bundle.identity.subject, {
//   tenant: bundle.tenant, organizationId: bundle.org.organizationId,
// })
// Include sync_engine in security.tenancy.tables when applying tenant rules.
const engineMutation = syncEngineMutation(auth.authMutation, {
	scope: (ctx) => ({ tenant: ctx.tenant, organizationId: ctx.org.organizationId }),
})
export const rename = engineMutation({
	args: k.strictObject({ id: k.id('contacts'), name: k.string() }),
	returns: k.id('contacts'),
	handler: (ctx, args) => ctx.commands.exec('rename', args), // existing Effect command and services
})
```

`syncEngineRules(subject, scope)` supplies own-row read/insert/modify policies for deny-default writers; compose them with the app's tenant/role rules instead of opening the table globally. `syncEngineTable({ fields: { organizationId: v.string() } })` supports extra columns in a native schema too. Supply every extra column through the wrapper's trusted `scope(ctx)` callback; all extra field names, sorted, extend the `[subject, clientId]` lookup index. They are not caller args. The engine reserves its identity/high-water/lifecycle fields. Tenant columns are optional for deduplication but supported for hosts whose schema requires explicit ownership on every table.

For tenant-first schema rules, set `scopeFirst: true` on **both** the table helper and the server wrapper (or direct/Effect helper). It produces `[tenant, ...otherScopeFields, subject, clientId]` for lookup and `[tenant, ...otherScopeFields, updatedAt]` for cleanup. `tenant` comes first when declared; remaining scope names sort alphabetically, independent of object insertion order. Without `tenant`, all scope names sort alphabetically. The default order is unchanged. Use `cleanupSyncEngine(ctx, { olderThan, scope: trustedScope, scopeFirst: true })` with every declared scope field, running once for each trusted tenant/scope; it scans only that index range. `syncEngineRules` checks the same values regardless of index order. Schema/runtime order mismatches fail index validation rather than scanning globally.

If the host requires a literal `tenantTable` declaration, it may own the same engine schema contract instead of using `syncEngineKTable`:

```ts
const ledger = tenantTable(SYNC_ENGINE_TABLE, {
	organizationId: k.string(),
	subject: k.string(),
	clientId: k.string(),
	lastSeq: k.number(),
	results: k.array(k.object({
		seq: k.number(),
		resultJson: k.string().optional(),
		functionName: k.string().optional(),
		argsHash: k.string().optional(),
		appliedAt: k.number().optional(),
	})).optional(),
})
ledger.table
	.index('by_subject_and_clientId', ['tenant', 'organizationId', 'subject', 'clientId'])
	.index('by_updatedAt', ['tenant', 'organizationId', 'updatedAt'])
// tenantTable supplies tenant and updatedAt. Register this boundary in relations.
const engineMutation = syncEngineMutation(auth.authMutation, {
	scopeFirst: true,
	scope: (ctx) => ({ tenant: ctx.tenant, organizationId: ctx.org.organizationId }),
})
```

Import `SYNC_ENGINE_TABLE` from `cvx-kit/sync/server` and `tenantTable` from `cvx-kit/table`. Preserve the fixed table name, field types and both index names/orders. The package helper is a kit table boundary; it does not label itself as a host `tenantTable` declaration.

For a command already inside an Effect handler, import `applySyncEngineEffect` from `cvx-kit/effect` (keeping the optional Effect peer out of the plain server entry) and use `applySyncEngineEffect(ctx, args._sync, commandEffect, { scope: trustedFields, args })`. It returns an Effect with the command's original typed failure and service channels, runs in the same transaction/runtime, and advances the ledger only after command success. `applySyncEngine` accepts the same fourth options argument for ordinary callbacks. Both direct helpers require `args` containing the complete mutation arguments to retain results; they exclude `_sync` from the fingerprint. Omitting `args` keeps deduplication but disables retained replay results. The wrapper supplies arguments automatically. Compose `syncEngineArgs` into the mutation's arg fields; remove `_sync` before passing the app input to its command. Effect error projection preserves the engine acknowledgement separately from the app's error contract. A command failure rolls back its writes and the ledger together.

`cleanupSyncEngine(ctx, { olderThan, limit })` removes at most 1,000 idle rows through the updatedAt index. Call it only from an internal maintenance mutation. Retain rows longer than the longest supported offline interval: cleanup ends the exactly-once window, and a very old client can replay a previously applied effect. This bound is explicit; no finite cleanup policy can promise indefinite deduplication.

Adopt the engine where saved startup rows, local joins or offline commands justify its bundle/storage cost. Cold reads still wait for Convex. Screens already kept warm by existing hooks may see little improvement. Memory is useful for local joins/predictions, not durable startup. Measure the app's real network and data shape before moving an entire application.

`retryWrite(id)` replaces only a settled, ambiguously rejected native call, preserving its write id and server-ledger sequence. Pending native calls and successful calls awaiting durable acknowledgement are reused. Terminal server rejections are already settled: invoke the named mutation again to make a new write; `retryWrite` reports this explicitly.

A throwing prediction does not cancel the ordinary server command. The engine rolls back all partial edits from that callback and sends without that prediction; `getWriteState().predictionErrors` exposes `{ id, message }` diagnostics, retained after success until purge/session teardown (bounded by `writes.maxEntries`, default 1,000). The command promise still reports its own server outcome. Fix the prediction before relying on recovery inference.

`kit.close()` is terminal for that kit. A standalone `kitCollection` owns its session, so its `utils.close()` is also terminal. Unsent admitted callers reject with an error whose stable `code` is `WRITE_STORED_ON_CLOSE`: the write is still stored and will be sent on the next open. Do not interpret that error as a failed server write or automatically submit it again. Scope switches, including `setScope(null)`, and ordinary session detachment instead stop presentation and leave callers following their durable command. A later session using the same resolved adapter and client adopts that command. Both paths fence new handoffs; neither cancels a call already handed to Convex. An in-flight caller continues to observe its native result. A native call that never completes cannot be given a fabricated result; a matching ledger acknowledgement instead settles from its retained replay/peer result or rejects unknown when unavailable.

A kit collection keeps its handle and dependent live queries through confirmation, scope changes, purge and retryable reopening. A subscriber mounting between sessions sees loading with no departed-scope rows; first readiness follows publication of the initial rows. A real terminal `kit.close()` or `utils.close()` disposes the handle and its dependent queries. Unmount consumers before terminal close; mounting a new live query on that closed handle throws `Collection is closed`. A successful `utils.release()` also ends that individual handle; declaring the collection again creates a new one. Construct a new owner to subscribe again after terminal close.

Explicit purge rejects commands proven never handed to the SDK with `WritesPurgedError` (`code: 'WRITES_PURGED'`). Those commands cannot later be sent. A call already handed to Convex cannot be cancelled by purging local storage: its caller follows the native success or rejection. If a removed command has evidence of a prior handoff but its native result is unavailable, it rejects with `WriteOutcomeUnknownError` (`code: 'WRITE_OUTCOME_UNKNOWN'`), not a claim that the write was cancelled. Registry epoch retirement instead rejects unsent callers with `ScopeRetiredError` (`code: 'SCOPE_RETIRED'`); already handed-off calls still follow their native result.

While offline, `utils.flushWrites()` waits for local admission and preparation, then resolves without waiting for connectivity. `utils.release()` rejects while session writes remain pending; finish or discard them before releasing a collection. To close a standalone owner while preserving unsent commands for the next open, use `utils.close()`.

After reconnect, delivery waits for query/auth resync and the matching viewer identity. An unrelated native mutation replay does not delay handoff once that evidence is ready; snapshot acknowledgement and refusal recovery still wait for authoritative evidence without native overlays. Related queued kit writes retain FIFO order, so a write whose reply was lost can delay its successors until the real reply arrives.

Known native successes settle callers without waiting for durable acknowledgement. Definitive rejections retain sender/attempt validation, so an obsolete rejection cannot fail a peer's newer attempt. Detached acknowledgement repair retries with capped exponential backoff while the process lives (up to 30 seconds between retries); another session can also repair it using the retained native outcome, without resending. If the process exits, fallback recovery of an unknown sent record still requires landed evidence or a host decision; process-local outcomes do not survive a reload. Proven registry retirement rejects detached unsent callers with `ScopeRetiredError` only for the retired epoch. New-epoch commands remain independent.

A held queue pauses sends, not explicit host decisions: `discardWrite` still removes a pending record while held, and it cannot reappear when the host resumes. `retryWrite` may authorize another attempt while held; sending waits for resume.

Native delivery has one synchronous handoff gate. It checks the current run, write revision, connectivity, hold/purge/close state, durable claim and sender after subscriber notifications; it registers the SDK call before calling the native client. Subscriber-triggered purge, close or discard cannot start a later call from that old run. Recovery queries and host uncertainty callbacks are interruptible by those same decisions; interrupting a wait does not undo a server call already made. A cancelled host callback's returned promise remains observed, so a later rejection does not escape as an unhandled rejection. Presentation retry timers are cancelled on close.

Local caller settlement follows the logical write's durable terminal evidence independently of the drain generation or current lease owner. Every native call and outcome is bound to its sender and unique attempt id. A known success proves the logical write happened and can acknowledge it even after a peer takes the claim. A late success from an older local attempt supersedes uncertainty even when no native wait remains: it wakes durable acknowledgement and subsequent writes without another native call. That acknowledgement does not wait behind an unrelated unresolved native call. Hold/offline pause sending and presentation, not acknowledgement of a registered success; purge/close/discard still fence late outcomes. A rejection proves only that attempt failed: it can retire the durable write only while its sender and attempt still match. If a peer's newer attempt is pending, the original caller stays pending rather than reporting the older rejection as the write's outcome. This applies in both modes; ledger recovery resends the same envelope in FIFO order, while fallback recovery without a matching call needs positive landed evidence or a host decision. An offline rejection is ambiguous: ledger mode retries the envelope on recovery; fallback holds it for an explicit retry/discard.

Any tab with confirmed authority for the scope can deliver a queued write under the normal lease and attempt checks, including while its issuing tab is offline, confirming, or detached from that scope. The issuer does not hold a delivery lock. After receiving the native reply, the delivering tab stores the encoded result or coded server rejection in the same outbox transaction that ends delivery. The issuing session reads that outcome from storage and settles its original caller, including after an internal scope/session replacement. Channel messages only wake a storage read; they do not carry trusted outcomes. Settled durable records are excluded from FIFO and prediction replay and are never sent again. A local caller still awaiting its original native result remains in `pending` and `pendingCount` independently of durable retirement.

Stored replies have a separate budget from pending commands: at most 100 outcomes and 1 MiB of encoded records per scope, with a 64 KiB limit on each encoded result or rejection. They do not consume the pending queue's admission bounds. A tab collects its own available replies before pruning in the same storage transaction. Other uncollected outcomes are evicted oldest-first when the budget fills. There is no cross-tab issuer-liveness priority; another tab can evict an active issuer’s oldest reply before that issuer picks it up. An oversized reply stores an unknown marker instead of its payload. The delivering tab's own caller still receives the real native reply; a different issuing tab receives `WRITE_OUTCOME_UNKNOWN` if its payload was oversized or evicted. Stored diagnostic messages are truncated to at most 4 KiB (with an ellipsis); the local caller keeps the original error. These limits never turn successful application into a fabricated server rejection. Most mutation replies are an id or `null`; return a small result when peer delivery must preserve it.

The issuer deletes a successful outcome after pickup. A rejected outcome leaves diagnostics subject to the configured failure retention; disabling or clearing those diagnostics does not discard an uncollected reply. Outcome payloads are retained for at most five minutes to bound abandoned storage. Active queues remove expired payloads; storage opened later prunes them on its next operation. Pickup normally follows a channel notice, with a 250 ms point-read fallback while a local caller remains. An issuer suspended beyond that window can receive `WRITE_OUTCOME_UNKNOWN` instead of its original result. Purge deletes the outcome with the scope's other records. Queued commands from older versions migrate with their existing lease and recovery rules.

A matching ledger `already-applied` acknowledgement proves application. The server retains the original result for the last **eight applied sequence numbers per ledger row**, for **60 seconds after application**, capped at **8 KiB UTF-8 Convex JSON per result** (about 64 KiB of result payload per row plus metadata). Each retained result is stored as the string `resultJson`, `JSON.stringify(convexToJson(result))`. Neither `syncEngineTable()` nor `syncEngineKTable()` declares `any` unless you pass `rc23Results: true` for an rc.23 upgrade (below), so a `defineRelations` registry can own the `k` form. Oversized results succeed normally but occupy a sequence slot without a retained payload; `undefined` is retained as `null`. Expired payloads are pruned on the next successful write to that ledger row. Expiry does not reset the high-water mark or permit re-execution.

A retained result is bound to the server-reported function identity and a SHA-256 fingerprint of canonical Convex arguments, excluding `_sync`. The wrapper captures the original arguments before kit customizations transform or consume fields; an untracked builder disables retention. Object key order does not change the fingerprint. Convex's `ctx.meta.getFunctionMetadata()` supplies the component path and exported `module:function` name; neither comes from a caller argument. The entry stores their collision-free `JSON.stringify([componentPath, name])` pair as `functionName`, the lowercase SHA-256 hex as `argsHash`, and the server application time in milliseconds as `appliedAt`. A different function, different arguments, missing server metadata, an expired entry, or a legacy entry without the binding fields receives `already-applied` **without** `result`. Older backends without the metadata operation keep deduplication but cannot retain replay results. No result crosses function boundaries. The client first collects any exact durable peer outcome, then uses an available replay result. If neither exists, it promptly rejects `WRITE_OUTCOME_UNKNOWN`; application still succeeded. Terminal ledger unknown records are removed in the same pass for their issuer and cleaned on open after reload; they are never resent.

Within those 60 seconds, the same authenticated subject replaying its own identical request can receive the result it was entitled to when the write applied, **even if its permission changed afterward**. The handler and its authorization are not run again on a duplicate. For mutations whose results must not have that exposure, use `syncEngineMutation(appMutation, { retainResults: false })`; the direct and Effect helpers accept the same option. The original call still returns its normal result and deduplication remains active. After a lost reply, the caller receives `WRITE_OUTCOME_UNKNOWN` unless an exact durable peer outcome is already available. Turning retention off also prevents that wrapper from returning previously retained ledger results.

Redeploy the additive ledger schema **before or together with the updated mutations**. `syncEngineTable()` includes optional `results` and optional request-binding/time fields on each entry; handwritten ledger tables must match the schema shown above. Existing ledger rows and older clients remain accepted, including rows written before 2.0 without request bindings; those entries are treated as having no recoverable result. Redeploy the backend to enable retained replay results; a client-only upgrade cannot reconstruct an old result. Without a ledger, an unknown sent write still requires landed evidence or a host decision; native request deduplication alone must not be treated as a guarantee across a connection that never established its session.

**Upgrading from 2.0.0-rc.23.** rc.23 stored each retained result as `result: any`. The current runtime writes `resultJson`, never reads `result`, and drops it from a row on that row's next write, so a result kept by rc.23 is never replayed. Writes made before the upgrade are acknowledged without a result (`WRITE_OUTCOME_UNKNOWN` for a caller that lost its reply). Never delete ledger rows: that drops `lastSeq` and lets queued writes apply twice.

- `syncEngineTable()` or `syncEngineKTable()`: deploy once with `rc23Results: true` added to the options you already pass, for example `syncEngineTable({ ...options, rc23Results: true })`. That entry accepts both shapes, so the schema push passes with rc.23 rows, including rows rc.23 writes while the deploy runs. While it is set, a relations registry that owns the `k` table cannot compute its identity, as on rc.23. Then run the cleanup below until it finishes, remove `rc23Results` and deploy again.
- A table declared by hand from rc.23 (for example a `tenantTable` with `result: k.any().optional()`): add `resultJson: k.string().optional()` (or `resultJson: v.optional(v.string())`) to the `results` entry next to `result`, keep `result`, and deploy. To remove `result` later, run the cleanup below until it finishes, then delete the `result` line and deploy again.

```ts
// convex/syncLedgerUpgrade.ts. Start it once:
// npx convex run syncLedgerUpgrade:clearRc23Results '{"cursor":null}'
import { v } from 'convex/values'
import { internal } from './_generated/api'
import { internalMutation } from './_generated/server'

export const clearRc23Results = internalMutation({
	args: { cursor: v.union(v.string(), v.null()), cleaned: v.optional(v.number()) },
	handler: async (ctx, { cursor, cleaned = 0 }): Promise<{ done: boolean; cleaned: number }> => {
		const page = await ctx.db.query('sync_engine').paginate({ cursor, numItems: 50 })
		for (const row of page.page)
			if (row.results?.some((entry) => 'result' in entry)) {
				await ctx.db.patch(row._id, {
					results: row.results.map((entry) => ('result' in entry ? { seq: entry.seq } : entry)),
				})
				cleaned++
			}
		if (page.isDone) console.log(`clearRc23Results done: ${cleaned} rows cleaned`)
		else
			await ctx.scheduler.runAfter(0, internal.syncLedgerUpgrade.clearRc23Results, {
				cursor: page.continueCursor,
				cleaned,
			})
		return { done: page.isDone, cleaned }
	},
})
```

Deploy the file together with the `rc23Results` push before running it. The cleanup walks the table once in creation order, 50 rows per transaction, and schedules the next page until the end. It keeps every `lastSeq` and every current entry that has no `result`. It has finished when the deployment logs show `clearRc23Results done: N rows cleaned`, and the last scheduled run returns `{ done: true }`. If that line never appears, a run failed (for example on repeated write conflicts under heavy traffic) and the chain stopped: start it again from `{"cursor":null}`. Once rc.23 code is no longer deployed nothing adds `result` again, so one complete pass is enough. Either way, the push without `rc23Results` (or without the `result` line) checks every row and reports any row the cleanup missed instead of deploying; run the cleanup again and push again. To roll back to rc.23, declare the ledger by hand with both `result` and `resultJson` (the `syncEngineTable({ rc23Results: true })` entry shape), because rc.23's own helpers reject rows holding `resultJson`; rc.23 replays nothing from them.

When a peer has already removed the durable row, a local known success still settles with its own result. A pending local native call keeps its caller pending across reconnects and internal kit-session replacement; its eventual result settles the caller independently of queue progress. If no original result remains recoverable, the caller rejects with `WRITE_OUTCOME_UNKNOWN`, which does not claim that the server failed the write. Closing the native client is terminal: its pending results become unknown. Public `kit.close()` settles every caller: an unsent stored write rejects with `WRITE_STORED_ON_CLOSE` and remains recoverable on the next open; a sent write without its result rejects with `WRITE_OUTCOME_UNKNOWN`. A hold can defer presentation/refresh but cannot strand a caller after durable acknowledgement. Every local retirement (including peer acknowledgement/removal, discard, purge and close) interrupts the delivery continuation and restarts delivery of eligible successors. Queue progress does not wait for an abandoned SDK promise; a still-live caller can keep waiting for its result. The SDK call remains observed and its possible server effect is not cancelled. Uncertainty remains visible while fresh evidence is being rechecked; a probe alone does not clear it. Bounded backoff polling rechecks uncertain effects and peer-held metadata, so later positive fresh evidence or a peer resume can make progress without a manual retry. Absent/unknown effects stay held. Foreign claims use the same retry timer; missing mutation definitions wake on registration or peer-terminal polling. A blocked successor follows its predecessor’s wake-up source. Connectivity changes and local resume wake the remaining send gates.

## Created row identity

A mutation returning a bare string ID is linked automatically. For an app command returning an object, declare how to extract its row key; its promise still resolves with the original result:

```ts
create: {
  mutation: api.notes.create,
  key: result => result.id,
  // Compare stable app fields when the server stamps createdAt/updatedAt.
  matches: (serverRow, predictedRow) =>
    serverRow.body === predictedRow.body && serverRow.author === predictedRow.author,
  optimistic: (args, tx) => tx.insert({ _id: tx.localId(), ...args }),
}
```

The temporary row and real row swap atomically in either subscription/result arrival order, across loaded pages and declared `tx.in` targets. `utils.getRowKey(row)` preserves the same-session display identity. Before a temporary create's result key arrives, correlation hides **at most one** previously unseen matching server row per pending insert. By default every field set on the predicted row must equal the server row's field, ignoring the temporary identity; same-write patches are included. Other rows appear immediately, even while the write is unresolved or uncertain. Optional `matches: (serverRow, predictedRow) => serverRow.clientKey === predictedRow.clientKey` can use an app-supplied unique correlation field. It is synchronous and must be pure; for `tx.in` targets use fields shared by their projections. Two users creating identical rows can still be miscorrelated by the default. This includes predicted `createdAt`/`updatedAt`: if the server stamps different timestamps, `key` alone cannot correlate the row before the result arrives, so both identities can briefly appear. Fields absent from mutation args are still compared: predictions may intentionally derive business fields, so dropping those comparisons would be ambiguous. If the server changes predicted fields, both identities can appear until the result key arrives; provide correlation or use stable app keys to avoid that ambiguity. Existing rows continue updating. The `key` callback must be pure and return the actual key used by `getKey` (normally `_id`).

### Rebuilding queued changes after reload

A collection with queued writes needs an `optimistic` callback to show its unsent changes after an offline reload. Persisting a command alone does not describe how its arguments change a row. The callback receives the mutation arguments and a `KitEditor` transaction; it runs again against restored saved rows before subscribers receive them. Keep it synchronous and free of side effects.

When arguments contain an id, use `tx.update(args.id, ...)`. When they do not (for example, a mutation that updates the current viewer’s profile), select the intended row from the collection’s restored `toArray`, obtain its key with `collection.utils.getRowKey(row)`, and pass that key to `tx.update`. The editor has no lookup method and cannot infer which row the server will select. For several rows, use a stable application selector; do not pick the first row unless the query is a single-record query. Cross-collection changes use `tx.in(otherCollection)` and require that collection to be declared as well.

The returned reply’s `.stored` promise confirms durable local admission in the current page. The promise itself does not survive reload. Subscribe to `getWriteState()` / `subscribeWrites` and use `pendingCount` plus the pending entries for a “saved on this device, waiting to send” indicator after reload. The main reply reports the server outcome, which is a separate event.

## Failed payload retention and write state

Rejected writes keep their original arguments **on the device**, for diagnostic/retry UI. `discardWrite(id)` durably deletes either a pending or failed record; `clearFailed()` deletes the scope's failed list without deleting pending work or changing its held status. Defaults retain the newest **100 failures for seven days** from rejection. Configure `writes.failedMaxEntries` / `writes.failedMaxAgeMs`; zero for either disables retention. Open sessions prune at expiry even offline; closed storage is pruned on next opening, so expiry is not secure erasure while the app is closed. Await discard, clear or purge when payload deletion must be durable; storage errors reject and remain observable. Logout must still purge the scope.

`getWriteState()` is a stable subscription snapshot with `online`, `canDeliver`, `pauseReason`, `held`, `pendingCount`, `pending`, `failed`, `predictionErrors` and optional `error`. Pending entries contain `id`, `name`, `args`, `collectionId` and `status` (`saving`, `queued`, `sent`, `confirming`, `uncertain`). Render uncertainty by filtering `pending`; there is no `uncertain` property. Failed entries contain the original encoded args and rejection metadata. A zero pending count does not imply the failed list is empty. The main promise can settle before `pendingCount` drops: it reports the known server outcome, while the count includes work awaiting durable acknowledgement/removal from the local outbox. If that storage transaction fails, the record must remain recoverable.

`pauseReason` is one of `none`, `offline`, `confirming`, `preparing`, `held`, `storage` or `scope`. It describes the current delivery gate: a lost or failed transport connection, first connection or viewer evidence pending, activation pending, an explicit delivery hold, unavailable storage, or no usable scope. Storage failure takes precedence over a closed session caused by that failure. An ACTIVE first scope displays saved and confirmed server rows during confirmed preparation and reports `preparing`; a retired-at-open scope remains hidden until activation. `none` means the scope can deliver; individual records still have claim and transaction guards. `holdCause` describes the subtype of an actual hold; it is not another pause state. The `getState`/`subscribeState` and `getWriteState`/`subscribeWrites` pairs are `useSyncExternalStore`-safe: unchanged public values preserve snapshot identity, including across lazy engine attachment.

## Connectivity

Online means the Convex SDK reports its WebSocket connected **and**, where available, `navigator.onLine !== false`. It stays true during an in-flight native send and a same-viewer token refresh without a socket drop. `canDeliver` additionally requires confirmed viewer evidence, activation, usable storage and no hold. It is false with `pauseReason: "preparing"` when every pending delivery is blocked by a missing declaration, uncertainty, a foreign claim or FIFO predecessors. It reports current local eligibility to progress the queue, not successful server application or a guarantee that every pending write can be sent. An empty eligible queue can report true. An ordinary pending native mutation does not revoke that authority. No new handoff occurs while that gate is false. Browser online/offline events update both read and write subscription state and wake delivery. The SDK's `connectionState().isWebSocketConnected` reports socket state; it can remain true until a socket failure is observed, even after browser offline emulation. A platform offline event immediately changes a `live` read to `stale` and prevents native handoff. Rows remain visible. Reconnection alone does not make a read live: a fresh server answer does. Neither signal proves a request will succeed or skips claim, revision, hold, purge, refusal or handoff guards. Node/Expo hosts without browser events rely on the SDK signal; custom clients without either signal are assumed connected.

### Native replay completion

For the installed Convex **1.51.0** SDK, a replayed mutation reply can arrive after the client already observed its commit timestamp. The SDK may leave that exact request `Completed` until another transition arrives. While a matching native mutation remains pending, the kit polls at 250 ms, checks the captured SDK request ID, mutation path and exact request object, and drains completion only when the completed request timestamp is at or before the **current remote-query timestamp**. It uses the SDK’s completion removal and query-result notification methods. It does not infer mutation success from row equality, advance the SDK timestamp from a mutation reply, or issue another mutation to obtain completion. The timer ends when the request disappears, the caller settles, the client closes or reconciliation throws.

This workaround uses private SDK methods and request shapes. Native sync compatibility was verified on 1.46.0–1.51.1; later releases remain unverified. Required hooks are validated structurally before native admission and again during inspection, including the completed timestamp comparator. Unsupported or changed shapes and reconciliation exceptions stop polling and report `NATIVE_RECONCILIATION_FAILED` once through the host-observable `KitState.error` channel with read status `error` (and the scope error channel used by `KitScope onError`); it does not fabricate a mutation result, and an already-issued native promise remains observed. A later ordinary SDK settlement clears that inspection diagnostic. See [native replay settlement tests](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-native-replay-settlement.test.ts).

### Inspect an outstanding write

Accord’s captured never-settling caller came from a replay answered by the kit ledger with `already-applied`, after the SDK had removed the native request. The kit now consumes that acknowledgement and settles the caller with its retained result, or promptly rejects `WRITE_OUTCOME_UNKNOWN` when no result is recoverable. The separate SDK `Completed` ordering repair above remains defensive hardening. Attach tracing before issuing writes to inspect other delayed callers:

```ts
import { createKit, createWriteTrace } from 'cvx-kit/sync'

const trace = createWriteTrace()
const kit = createKit({ client, scope, adapter, writes: { trace } })
// When the app detects a caller pending too long:
const outstanding = await trace.dump()
trace.clear() // forget diagnostics; does not cancel writes
```

Tracing is opt-in and memory-only. Disabled hooks allocate no tracing records, callbacks, timers or I/O. The handle logs nothing automatically and adds no polling or subscriptions. Each explicit dump reads the actual outbox for outstanding callers without starting delivery or recovery. It returns write ID, scope, an opaque client ID, issue/elapsed time, durable status (`queued`, `sent`, `settled`, `failed`, `missing`, `unavailable`), socket generation at issue and the latest SDK `connectionCount` observed on dump. Each local attempt includes sender/attempt IDs, issue/elapsed time and an exact native request ID/status when correlation is supported. `unsupported` or `unavailable` describes missing diagnostic evidence, not a mutation failure. Custom, deferred or reentrant transports are not guessed.

Arguments, results, errors, function names, credentials and raw client/request objects are excluded from dump output. Scope and write IDs are still application metadata; choose where the host sends a dump. Pending callers retain the client/adapter identities needed for inspection until settlement or `clear()`. Logical caller tracking survives durable removal; unsettled local callers remain represented in `pendingCount` and `pending` until settlement, which removes trace entries independently of outbox cleanup. The handle is not a durable log and cannot reconstruct writes issued before it was attached. See [write trace tests](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-write-trace.test.ts).

### Host client terminal close

The kit wraps the host client's public `client.close` method and delegates to the original method with its receiver and arguments, preserving its return value. This wrapper is retained because callers can outlive a detached/replaced kit session and still need terminal-close observation: pending native results then reject with `WRITE_OUTCOME_UNKNOWN`. The installed Convex 1.51.0 SDK exposes connection-state subscriptions, but no public terminal-close listener; a disconnected socket alone does not prove terminal closure. The wrapper notifies retained callers and tears down boundary observers before invoking native close. Hosts composing their own close wrapper must preserve delegation to the wrapped method. Closing a kit does not close the host-owned Convex client. See [client lifecycle tests](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-client-lifecycle.test.ts) and [detached caller tests](https://github.com/ImRLopezAG/cvx-kit/blob/main/test/kit-detached-liveness.test.ts).

## Collection identity and release

Within one client/adapter/scope session, repeating a collection `id` with the same query, canonical caller args, page size and alias/function names returns the **same collection object**. The first declaration owns its callbacks (`getKey`, predictions, result-key extraction); define it once outside render and reuse it. Changing query, args, page size or aliases under that ID throws; use a distinct ID or release first. A thunk may change args through `refresh()` as before.

For the same query with several argument sets, declare one collection per set with a distinct id. This is the intended pattern; each handle has its own saved rows, range and subscription, and unused handles stay idle:

```ts
const feed = (id: string, args: { unreadOnly?: boolean; tier?: string }) =>
	kit.collection({ id, query: api.notifications.feed, args, pageSize: 20 })
const newest = feed('feed:newest', {})
const unread = feed('feed:unread', { unreadOnly: true })
const needsYou = feed('feed:needs-you', { unreadOnly: true, tier: 'needs-you' })
```

Collection mutation arguments may include rows from `useLiveQuery`, spread rows, and rows nested in arrays. The kit removes `$`-prefixed TanStack metadata from argument objects recursively before prediction, durable admission and send, without changing the original rows. The kit itself does not add those virtual fields; TanStack publishes them as enumerable own properties. Convex reserves `$` field names, so these cannot be legitimate mutation fields. Other extra fields still follow the server validator: pick fields when the mutation accepts only part of a row.

`await collection.utils.release()` stops its subscriptions, closes its in-memory collection and dependent live queries, and removes its session registrations. Saved snapshots remain for a later acquisition; it does not purge a scope. Reacquiring that ID creates a new collection. To preserve queued/cross-collection predictions, release rejects while **any session write** remains pending (including confirming); finish or explicitly discard those writes first. Use `kit.close()` to end the whole kit permanently, or `kit.setScope(next)` to switch its existing collection handles. Release is not reference-counted: callers sharing an ID share its lifetime. Await `kit.close()` so collection cleanup failures remain observable: lazy collection cleanup reports the normalized error through the scope error channel and rejects close with fallback code `COLLECTION_CLEANUP_FAILED`. Early invalidation-channel subscription failures during promised-adapter opening report fallback code `CHANNEL_SUBSCRIBE_FAILED` through the scope error channel instead of escaping as an unhandled rejection. Existing typed error codes are preserved by normalization.

## Component tests without a network

Import the optional test entry only in tests; it is absent from production bundles. It uses genuine kit/TanStack collections, isolated memory storage and typed fixtures, so a screen can keep `useLiveQuery` instead of stubbing Convex hooks:

```ts
import { testKit } from 'cvx-kit/sync/testing'
const fixture = testKit({
	queries: { notes: api.notes.list },
	results: { notes: [{ _id: noteId, body: 'saved' }] },
	mutations: { rename: api.notes.rename },
	handlers: { rename: () => null }, // use the ordinary mutation's actual result shape
})
const notes = fixture.collection({
	id: 'notes',
	query: api.notes.list,
	mutations: { rename: api.notes.rename },
})
await notes.utils.awaitSync()
// Supply notes/fixture through the same app provider your screen normally uses.
// Render the screen, then simulate a subscription answer:
await fixture.setQuery('notes', [{ _id: noteId, body: 'fresh' }])
expect(fixture.mutationCalls('rename')).toEqual([])
await fixture.close() // in afterEach
```

`testKit({ confirmed: false, scope: 'viewer', ... })` creates a fresh unconfirmed fixture. Mutations persist and predict with `canDeliver: false`; no mutation handler runs until `await fixture.confirm()` supplies connected, resynchronized fixture evidence. This is deterministic test evidence, not token authentication or a simulation of native network timing. Use `setScope(null)` to exercise refusal/sign-out detachment while retaining queued commands.

`testKit({ scope: null, ... })` exercises the same pending-viewer gate: live fixtures render, mutations reject and no handler is called. Omit its optional fixture scope to keep the existing `cvx-kit/testing` default. Call `await fixture.setScope('viewer')` or `await fixture.setScope(null)` and reuse the same collections and fixtures.

For a query that has not answered, use `results: { notes: testKit.loading }`. The first `awaitSync()` remains pending until `await fixture.setQuery('notes', rows)`. `testKit.loading` also works with `setQuery`; after a prior answer it preserves those rows and their current state rather than inventing a new loading transition. Use `testKit.error(new Error('Query failed'))` initially or with `setQuery` to exercise the real error/refusal policy; ordinary server errors clear the source, while errors exempted by `isRefusal` may leave it stale. A direct fixture client query also waits through loading, and helper close rejects pending fixture reads.

Fixtures accept object/null, list or native pagination results; use an args callback for per-record queries or cursor-dependent pages. Mutation handlers can update supplied query results with `setQuery`; missing handlers fail visibly rather than making a real request. This replaces the old `useQuery`/`usePaginatedQuery` stubs at the app's collection provider boundary.

## Opening from the last known scope

Close kits before their scope registry. When `openedScopeRegistry` receives a promised adapter, its `close()` returns `Promise<void>`: use `await device.close()` to observe opening/unsubscribe failures. Closing during an in-progress adapter open waits for that open and unsubscribes once; closing a never-started registry does not start the adapter. Failures reject with the normalized original error and fallback code `SCOPE_REGISTRY_CLOSE_FAILED` (an existing typed code is preserved). A registry created with an already-resolved adapter retains synchronous `close(): void`; `await` also works for that form. Registry close releases its listener, not the host-owned adapter.

Only after public authentication confirms the viewer, an app whose effective grants arrive from a live auth query may reopen under this deployment/viewer's last confirmed scope and replace it when fresh grants differ. On a surviving client, use a pending kit (`scope: null`) while authentication is loading or unauthenticated; do not open the hinted string scope. The fresh-page server-session path above may restore that viewer's historical partition before Convex confirmation, with its stated offline permissions limit; a bare storage hint never identifies the viewer. `lastKnownScope` is a convenience storage hint, **not authorization**:

```ts
import { createKit, lastKnownScope, openedScopeRegistry } from 'cvx-kit/sync'
const saved = lastKnownScope({ deployment: convexUrl, viewer: authenticatedUser.id })
// This code runs only after useConvexAuth/onChange confirms this viewer.
const hint = saved.read()
// Optional historical, query-only preview. Do not register mutations here.
let device = openedScopeRegistry({ deployment: convexUrl, adapter })
let kit = hint ? createKit({ client, adapter: device.adapter, scope: hint }) : undefined
// A hint never authorises cleanup or activation. Offline, leave all scopes alone.
const confirmedScope = await loadFreshEffectiveGrantScope()
// Close the preview without purging any candidate scope's saved rows or commands.
await kit?.close()
await device.close()
device = openedScopeRegistry({ deployment: convexUrl, adapter })
// Only the authoritative, server-confirmed scope can authorise destructive cleanup.
const cleanup = await device.purgeOtherScopes({ keep: confirmedScope })
if (cleanup.superseded.length) {
	await device.close()
	throw new Error('Another tab signed in as a different viewer; resolve sign-in before opening')
}
await device.activate(confirmedScope)
kit = createKit({ client, adapter: device.adapter, scope: confirmedScope })
saved.write(confirmedScope)
// On logout: await kit?.purge(); await kit?.close(); await device.close(); saved.clear()
```

Use a trusted authenticated viewer identity and include tenant/effective-grants identity in the confirmed scope. A user whose grants were revoked since the last visit **can briefly see saved rows before the fresh server answer**, and indefinitely while offline; default refusal handling hides and durably erases them once any server query error arrives, including a plain error. Historical restoration then remains fenced by the refusal-cycle rule above. Apps that cannot accept that exposure must await confirmed grants before opening. Do not use this recipe on a shared unlocked device without that product decision. Close the provisional session before authoritative cleanup; never purge based on a hint, and never move its outbox to another scope. Cleanup keeps the confirmed scope, including its saved rows and never-sent commands, while retiring a different hinted scope and other viewers. If the network cannot confirm the scope, postpone destructive cleanup. The helper uses localStorage by default (or injected `storage`), partitions by deployment+viewer, and stores only a scope string. Handle storage access/quota errors normally; clear the hint and purge on logout. It has no effect in environments without storage and does not confirm grants itself.

The registry stores scope IDs only, per deployment and adapter backend, and its wrapped adapter registers before any scope payload operation. `await device.purgeOtherScopes({ keep: confirmedScope })` returns `ScopeCleanupResult`: `{ purged: string[], superseded: string[] }`. Each `purged` scope has its saved rows and pending/failed outboxes deleted and is fenced on disk. A `superseded` scope was activated by another tab after cleanup captured its epoch: its newer rows and commands survive. Treat this as another tab signing in as a different viewer: **do not open the kit; resolve sign-in**. Never retry by deleting that newly activated scope. Storage failures reject rather than returning a successful receipt. `keep` is required and accepts a nonempty scope string or nonempty list of server-confirmed scopes; empty input throws before deletion. A last-known hint cannot establish this confirmation. Use explicit sign-out `kit.purge()` to erase the current scope. Retirement atomically deletes the scope payloads and records its epoch plus a durable marker/retired hold, then notifies listening sessions to close. Activating an already active, unretired scope is a no-op that preserves its epoch, so tabs of the same viewer can coexist. Activation after retirement commits its cleanup and new epoch atomically; an older retirement cannot delete payloads belonging to a newer activation. Durable activation/retirement epochs bind each lifetime: delayed retirement messages from before its activation cannot close a newly activated lifetime; a retirement aimed at that lifetime still fences it. If the initial lifetime epoch cannot be read, the session closes rather than opening without retirement protection. Retirement tells live tabs through the channel, but durable fencing does not depend on that notification. A registry-bound native handoff checks its epoch and invokes the SDK synchronously inside the existing outbox transaction, excluding retirement until invocation returns; the previously committed sent intent survives a later transaction failure. No new native call starts after retirement commits. A native call already handed to Convex can still finish under that tab's own client and token; the server authorises it as that viewer. Cleanup cannot undo that server work. Hosts needing to stop pending native work must close the old tab's Convex client **before cleanup**. Custom adapters must hold transaction exclusion throughout the synchronous outbox callback and must not speculatively invoke or retry it. Await cleanup and check its receipt before opening the next viewer; do not call resume on an old viewer's session. `await device.activate(scope)` is an explicit trusted-host reopening step: if earlier retirement or interrupted cleanup left a marker/retired hold, it finishes deleting old payloads before clearing only that retirement state. It never revives old commands. The ledger client ID and sequence survive retirement and activation: keeping them is required for server deduplication. Query refusal markers also survive conservatively; affected rows remain hidden until a fresh eligible server success clears the marker through the usual acknowledgement path. Activation does not manufacture fresh viewer evidence or clear a refusal, and unrelated query rows do not inherit that marker. The same registry can activate a previously retired scope; old bound sessions stay retired. An initially retired lifetime stays hidden while the provisional session continues toward confirmation. The confirmed `beforeScope` hook may activate a new lifetime; the kit then verifies it and reopens automatically. Without activation, confirmed opening fails once with `SCOPE_RETIRED`; register/read alone never activates a scope. Optimistic rows are hidden alongside server and saved rows until activation. Call `await device.close()` when the registry is no longer used. With no shared invalidation channel, close old live sessions in the host as well; the registry cannot synchronously close another process without platform communication. Every snapshot, marker and outbox/ledger effect from a registry-bound session compares its bound epoch inside the same storage transaction. A mismatch rolls back, rejects with `ScopeRetiredError` and closes that session even if its channel notice has not arrived. An active session that observes retirement cannot admit new writes into a later lifetime; this differs from an initially dormant request waiting for its confirmed activation. Registry-free sessions perform no epoch read per write; session startup still reads the epoch once. The built-in adapters support atomic binding (memory lasts only for that adapter instance); a custom adapter must implement both `scopeRegistry` and `withScopeEpoch(scope, epoch)` with the same transaction guarantee.

Use deployment-qualified scope IDs (or a separate adapter database per deployment): payload storage is keyed by scope, while the registry's deployment key separates its inventory. The inventory tracks scopes opened through the wrapper; for pre-upgrade scopes, register any known old IDs before cleanup or erase the old adapter database as a migration. It does not discover unregistered viewer hints or replace sign-out purge. The per-viewer `lastKnownScope` hint can remain after another viewer's cleanup, but the associated rows/outbox have been deleted.
