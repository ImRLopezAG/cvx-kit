# Changelog

All notable changes to cvx-kit are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

**Semver contract (2.x):** breaking changes land only in major releases.
This applies to every public entry, including sync, with one exception: the
storage adapter interface for writing your own sync adapter may change in a
minor release. Minor releases add compatible features; patches contain
compatible fixes. Every release tag
gets a GitHub Release whose notes are this file's matching section.

## [2.0.2] - 2026-12-04

Fixes and guide corrections from the first application moved onto 2.0.1.

### Fixed

- `usePaginatedList` returned a new `rows` array, `failure` object and
  `fetchNextPage` function on every render, so grids that memoise on them
  re-ran each time. They now keep their reference until the data or the
  pagination state changes. Rows of pages that did not change keep their
  identity.
- When both the rotation pair (`CVX_QUERY_CURSOR_KEYS_JSON`,
  `CVX_QUERY_CURSOR_CURRENT_KEY_ID`) and `CVX_QUERY_CURSOR_SECRET` are set, the
  kit logs a warning, once per loaded module instance (Convex may load
  modules again for later calls, so it can repeat). The pair is still the one used, as
  before; the single secret was ignored silently.

### Added

- The `cvx-kit-codemod-v2` codemod reports `return-unprojected`: a handler
  that declares `returns` and visibly returns a database document or a spread
  of one. Extra fields fail native return validation in 2.x. The check reads
  syntax only and rewrites nothing; the migration guide lists what it misses.

### Guides

- Run `verifyRelations(relations)` in a test, not in the schema module, where
  it ran on every function load.
- The single cursor secret is the recommended setup. To switch from the pair,
  delete both pair variables; check the change on the deployment with a
  second page of a paginated query.
- New sync section for apps with record-level permissions: which data fits a
  kit collection, which should stay on plain Convex hooks, and what to purge
  on sign-out and organisation switch.
- Migration guide: which schema shapes give Convex a wider validator than the
  schema accepts, how to find `.partial()` call sites that relied on filled
  defaults, how to find handlers returning whole documents, and how a
  background job catches an old-format cursor and restarts.

## [2.0.1] - 2026-12-04

This is the first stable 2.x release. **2.0.0 is skipped.**

cvx-kit 2 replaces the Zod-based schema layer in 0.1.35 with `k`, built on
native Convex validators. Read the [2.0 migration guide](skills/cvx-kit/references/migration-v2.md)
before upgrading; migrate the Convex project together and run the supplied
`cvx-kit-codemod-v2` codemod first. Existing stored table shapes need no data
migration when declarations preserve the same fields and indexes.

### Added

- `k` schemas for parsing, validation, transforms, refinements, dates and typed
  ids, with JSON Schema and optional Zod conversion.
- `kTable` boundaries from plain field objects and `kVariantTable` boundaries
  from variant schemas, plus native-validator function registration helpers.
- Reactive paginated lists with range-aware updates, browser-safe filters,
  and native-ID relations.
- Supported local sync collections with saved rows, durable queued writes,
  optimistic predictions and viewer-scoped React integration. Storage adapters
  cover memory, IndexedDB, SQLite and Expo. Refusals clear saved rows and remain
  fenced across reopening until a fresh answer from the confirmed viewer;
  peer recovery asks each tab to obtain its own answer. Chrome is the priority
  browser. See the [sync guide](skills/cvx-kit/references/sync.md) for guarantees.

### Sync: read before relying on it

- Use `serverLedger` for any write that must not be applied twice. Without it,
  a queued write can be applied twice on the first reconnect after a late
  `setAuth`, because the Convex client then resends without its handshake.
- The ledger keeps the results of a client's last 8 writes (up to 8192 bytes
  each) for 60 seconds, so a replayed write resolves with the real result.
  They are bound to the same user, client, scope, function and arguments. Pass
  `retainResults: false` on a mutation whose result must not be kept.
- Sync on the native Convex client is verified with Convex 1.46.0 to 1.51.1.
  The peer range also accepts later 1.x releases; those are not yet verified
  for sync.
- The storage adapter interface (for custom adapters) is outside the 2.x
  compatibility promise; the shipped adapters are covered.
- Coming from a 2.0.0 release candidate: redeploy your Convex functions (the
  ledger table changed; from rc.23 with the server ledger, pass
  `rc23Results: true` or follow the hand-declared step in the sync guide)
  and reload every open tab and restart workers, because the stored format
  changed. A tab still on an older candidate reads storage as unavailable
  until it is reloaded.

### Breaking changes and migration

- Replace `zodTable`, `zodVariantTable`, `zodContract` and
  `effectZodApiBuilder` with `kTable`, `kVariantTable`, `kContract` and
  `effectApiBuilder`. The `cvx-kit/zod-table` entry is removed; table helpers
  live in `cvx-kit/table`. Replace `zid` with `k.id`.
- Table declarations take plain field objects. Function inputs and returns
  use `k` schemas or native Convex validators. Argument validation defaults to
  `KValidationError`; parsing is synchronous. Review the migration guide's
  unknown-key, transform, number, date, record and patch-default changes.
- Handler return values use native output validation: refinements and
  transforms do not run, and extra fields are rejected rather than stripped.
  Project DTOs explicitly in handlers.
- Cursor sealing and opening are asynchronous. Configure cursor keys, await
  `seal` and `open`, and restart pagination and jobs holding old-format cursors.
- Use `usePaginatedList` from `cvx-kit/react` for kit-engine pagination;
  native Convex `usePaginatedQuery` remains appropriate for endpoints using
  native `.paginate()`.
- Upgrade peers to Convex `^1.46.0` and convex-helpers `>=0.1.130 <0.2.0`.
  Effect APIs use optional Effect `>=4.0.1 <5`. Zod is optional (`^4.6.7`)
  and is needed only for interop. The package is ESM-only.

### Bundle size

- Unused named exports can be discarded by production ESM bundlers. Small
  trigger imports no longer retain unrelated validator construction. The
  package marks its import-time registrations accurately.
- `cvx-kit/zod/core` and `cvx-kit/zod/classic/core` expose conversion without
  installing prototype methods; a registry-only import is about 62 bytes
  minified with peers external. Existing `cvx-kit/zod` and
  `cvx-kit/zod/classic` still install methods on import. The explicit Mini
  installer is available at `cvx-kit/zod/install`. The `k` namespace retains its
  validator factories together.

## [2.0.0-rc.24]

Fixes what one application found on rc.23. **If you deployed rc.23 with the server ledger, read the upgrade step below before deploying.**

### Fixed

- A relations registry that owns the sync ledger table could not compute its
  identity on rc.23, because the ledger kept results in a field of any type.
  The visible effect was a rejected cursor reporting an unknown failure
  instead of `invalid-cursor`. Kept results are now stored as a JSON string,
  and a rejected cursor keeps its own error even when a registry has no full
  identity for another reason.
- A write made while the same viewer's token was being confirmed again was
  rejected `VIEWER_UNCONFIRMED` and not stored. This happened when an app
  applied its token twice, and on the Convex client's own token refresh. The
  same token, or a JWT whose claims differ only in `iat`, `exp`, `nbf`, `jti`
  and the OIDC bindings `at_hash`, `c_hash` and `nonce`, no longer counts as a
  new viewer. The write is stored and sent under the next viewer the server
  confirms in that scope. Any other claim change (an organisation switch
  changes `org_id`, `org_role` or `sid`), a different subject, an unreadable
  token and sign-out still count as a new viewer. So does a payload that is
  not strict UTF-8 or holds a number literal that does not round-trip through
  a double, such as an integer above 2^53.

### Changed

- Kept results are written to `resultJson: string` in each `results` entry.
  `syncEngineTable()` and `syncEngineKTable()` declare only `resultJson`, so
  neither declares `any`. Both take `rc23Results: true`, which also accepts
  rc.23's `result` while rc.23 rows remain. Apps that declare the table
  themselves add `resultJson` next to `result`.
- `rawFunctionArgs(ctx)` returns the caller's raw arguments in handler
  contexts of custom and Effect builders too (rc.23 onwards; earlier it
  returned an empty object there). They are caller input and must not be
  trusted. What an auth principal resolver receives is unchanged.

### Upgrading from rc.23 with the server ledger

One ordinary deploy is enough:

- With `syncEngineTable()` or `syncEngineKTable()`, deploy with
  `rc23Results: true`.
- With a table you declared yourself, add `resultJson` next to `result` and
  deploy.

rc.23 results are never replayed. While `result` stays declared, a relations
registry that owns the ledger still has no identity, as on rc.23. Run the cleanup mutation in the
[sync guide](skills/cvx-kit/references/sync.md) until it logs `done`, then
remove `rc23Results` or the `result` line and deploy again; that push reports
any row the cleanup missed. Do not delete ledger rows: that would let queued
writes apply twice.

## [2.0.0-rc.23]

Fixes what two applications and a whole-module read found on rc.22. **If you use the server ledger, deploy your Convex functions again:** the ledger keeps a write's result for a short time, and its table has one new optional field.

### Fixed (sync)

- A write could leave its caller waiting without end. It needed the server ledger, a write on the wire when the socket closed, and the first reconnect after the page loaded: the server had applied the write, the Convex client sent it again, and the ledger answered that it was already applied. The kit then neither settled the caller nor removed its stored record, while `pendingCount` read 0. The ledger now keeps the result of each of a client's last eight writes for 60 seconds (up to 8 KB each) and returns it to the same function called with the same arguments, so the caller resolves with the mutation's real result. When no result is kept, the caller rejects with `WRITE_OUTCOME_UNKNOWN` at once. Records left by rc.22 are removed when the store opens. Set `retainResults: false` on the ledger wrapper to turn result keeping off for a mutation whose result is sensitive.
- A plain server error on a query in one tab (for example a function timeout) blanked the same viewer's other tabs until the server happened to send them a new answer. They now ask for their own answer at once. Rows the server refused still leave memory and the device in the tab that was refused, and stay away after a reload, for every kind of server error.
- After the three automatic retries a query that had failed with a plain server error stayed in `error` until a reload. The kit now tries again, three times at most, when the page becomes visible, the network returns or the socket reconnects, at most once a minute.
- After a reconnect a write could wait for replies to unrelated requests before it was sent.
- When the kit reconnected the Convex socket and stopping it failed, the socket was not started again and nothing was reported. It is always started again, and a failure is reported with the code `SOCKET_RESTART_FAILED`.
- Errors thrown while closing a collection, a scope or a subscription were lost. They now reach `onError` or the collection's state.
- A reply the Convex client had received but not delivered to its caller is now delivered. This is a fault in the Convex client that also affects mutations called without the kit.

### Added (sync)

- `createWriteTrace()` lists the writes whose callers are still waiting, with their stored state and the Convex request they map to. It records no arguments, results or function names, and costs nothing until it is called.
- The sync reference opens with a numbered list of what the module guarantees, each with the test that proves it.

### Changed

- Without the server ledger a write can be applied twice. It happens when sign-in is applied after the socket opens and the socket closes with a write on the wire before the first reconnect; the Convex client then sends the write again and the server cannot tell it is a repeat. This is how the Convex client behaves for any mutation. Use the server ledger where a write must not repeat.
- Native sync is verified with Convex 1.46.0 to 1.51.1. Later versions are not verified.
- The types for writing a storage adapter are documented as outside the 2.x compatibility promise.
- Codemod: reports a contract whose schema it did not convert, reports intersections and `safeParse().error` reads, no longer reports code that is already migrated, and reports nothing on a second run. The migration guide covers test directories and files that keep Zod.

## [2.0.0-rc.22]

Fixes what one application found on rc.20 with several tabs open and writes made around a reconnect. All changes are in the sync module. **Reload every open tab after upgrading:** this release changes the stored format, and a tab still running an earlier release candidate stops syncing (its collections read `stale`, storage unavailable) until it is reloaded.

### Fixed (sync)

- A write could be reported as failed although the server had applied it. With two or more tabs of the same viewer open, another tab could deliver a write stored by the first; the first tab then found its record gone and rejected the caller with “Write retired without a local native result”. The tab that delivers a write now stores the mutation's real result, or the server's rejection, and the tab that made the write settles its caller with it. Any tab can still deliver any stored write.
- A write made in the moment after a reconnect, while the same viewer was being confirmed again, was rejected with `VIEWER_UNCONFIRMED` and not sent. It is now stored and sent once the viewer is confirmed, like a write made offline. A cleared sign-in or a different viewer is still rejected.
- A write that was acknowledged, rejected or discarded while saved rows were being prepared could have its predicted change applied again.
- A caller could wait without end when the Convex client was closed. It now rejects with `WRITE_STORED_ON_CLOSE` when the write is stored and unsent, or `WRITE_OUTCOME_UNKNOWN` when it was sent and no result exists.
- Every rejection the kit creates has a `code`. A write whose result cannot be recovered rejects with `WRITE_OUTCOME_UNKNOWN`; the kit never reports it as a server failure.

### Added (sync)

- After a query fails with a plain server error (no `ConvexError` data), the kit asks the server again by itself: after 1 s, 5 s and 30 s, at most three times per refusal. Rows stay hidden until the server answers that query successfully. A structured `ConvexError` is not retried. On the native client each attempt reconnects the socket, so every query on that client is asked again.
- A stored format number. A tab that finds a format newer than it understands stops reading and writing the store and reports storage as unavailable. Sign-out cleanup (`kit.purge`, `purgeOtherScopes`, scope retirement) still erases: if it cannot read the format it erases the whole store and returns `STORAGE_ERASED`, or `STORAGE_ERASURE_PENDING` while another tab keeps the store open.

### Changed (sync)

- `canDeliver` means a write can be sent now. It is `false` while connected when every waiting write is blocked. Use `online` for the connection. An app that takes its offline path on `canDeliver === false` now also takes it in that case.
- Results kept for another tab have their own limits: 100 results and 1 MiB per scope, 64 KiB each, removed after five minutes, oldest first. A tab whose result was removed gets `WRITE_OUTCOME_UNKNOWN`.
- A repeated plain failure in one tab no longer clears the rows of another tab that has its own successful answer.
- A tab running rc.21 or earlier cannot erase the store after it has been upgraded; run sign-out cleanup from a reloaded tab.

## [2.0.0-rc.21]

Fixes what a second application found running rc.20 in production mode with a real sign-in, and prepares the stable release. Sync is documented as a supported module from this release; see “Stability” in the sync reference.

### Fixed (sync)

- After an offline save and a reload, a subscriber first received the saved row without the change still waiting to be sent, and the change a moment later. A form that keeps its first value opened with the old value, and an autosave could send it back. A saved row now reaches subscribers together with its waiting changes. For this, declare every mutation that predicts a change, including one that edits another collection with `tx.in(...)`, before subscribing. Saved rows do not wait when no prediction callback is registered, or when the loaded outbox has no unsettled records for a registered callback. If a predicting mutation is declared later, its queued change still appears offline, a moment after the saved row.
- With the scope unchanged, a collection kept the status `live` after sign-in was cleared on the client. It now reads `historical` until the viewer is confirmed again. A scheduled token refresh stays `live`.
- `online` in write state follows the connection only. It could read `false` for a moment while the viewer was being confirmed on a connected client.

### Changed

- The sync reference has a “Stability” section: what the 2.x promise covers, what may be tuned in a minor release, and which Convex version the native client path was tested with (1.51.0).
- `engines.node` is `>=24.0.0`, as the README already said.
- The release workflow publishes only a version that matches its tag, is not a prerelease and has a changelog section. Continuous integration now also runs type checking, lint, the full unit suite, the sync browser suite and the packed-package checks.

## [2.0.0-rc.20]

Fixes what one application found on rc.19. All changes are in the experimental sync module.

### Fixed (experimental sync)

- A collection opened again while its query was still refused (`setScope(null)` then the same scope, a new kit on the same client, or a reload) stayed in `loading` without end. It now reads `error` with the code `QUERY_REFUSED`, and `awaitSync()` rejects. The server's original message is not kept across reopening; the message says the collection is waiting for a new answer from the server.
- When a refusal ended in one tab, the same viewer's other tabs stayed empty until the server happened to send them a new answer for that query, which might not come. The tab whose refusal ended now asks the others to fetch their own answer. A tab shows rows only from its own answer from the server for its own confirmed viewer; another tab's message never brings rows back.

### Changed (experimental sync)

- To fetch that new answer on the native Convex client, the kit reconnects the client's socket, once per refusal. Every query on that client is asked again and requests in flight are sent again with their original ids, as on any reconnect. A custom transport is resubscribed instead and must deliver a new answer, not a remembered one.
- A refusal seen through another tab has the code `QUERY_REFUSED`. It was `QUERY_FAILED`.

## [2.0.0-rc.19]

Fixes what one application found on rc.17 and a privacy defect present in every earlier release candidate. All changes are in the experimental sync module.

### Security

- Rows the server had refused could be shown and saved again. It needed the Convex client to still hold the answer it had cached before the refusal, for example because another subscriber kept the same query open, and the kit's scope to be opened again without a page reload (`setScope(null)` then the same scope, or a new kit on the same client). The cached rows then came back as `live`, the recorded refusal was deleted and the rows were saved. A refusal now lasts until the server answers that query successfully after the refusal. It survives reopening the scope, a new kit on the same client and a reload; an answer that was already in the client's cache does not end it.

### Fixed (experimental sync)

- On some warm reloads a collection's status went from `historical` back to `loading` for 35 to 55 ms while its saved rows were still there, so a screen that draws a skeleton for `loading` blinked. Once rows are showing, status stays `historical` until it becomes `live`.
- A paginated collection keeps all its saved pages while its scope finishes opening. It could fall back to the first page.
- A query the server refused while a token was being refreshed stayed in `error` until a reload. The kit now keeps the subscription, and the collection recovers when the server answers that query successfully for the confirmed viewer. Refused rows are still removed at once, from memory and from the device, and only a new answer from the server brings rows back.
- `awaitSync()` rejects while a query is refused. It could wait without end.
- An error in a collection's state always has a `message` and a `code`.

## [2.0.0-rc.18]

Makes single imports cheap. No change to the experimental sync module's behaviour.

### Fixed

- Importing one small export no longer keeps unrelated code in the bundle. Schemas and contracts that were built when a module loaded are now built on first use. A consumer importing three small helpers went from 54.8 KB to 1.2 KB minified with esbuild (54.3 KB to 1.1 KB with Rollup). A trigger helper such as `appendOnly` from `cvx-kit/triggers` went from about 36 KB to a few hundred bytes. An export that builds a schema, such as `paginated` or `rateLimit`, still brings the validator code with it.
- `sideEffects` in `package.json` now lists only the files that have them: the `cvx-kit/zod`, `cvx-kit/zod/classic` and `cvx-kit/json-schema` entries. A bundler could previously drop the classic Zod entry's installation.

### Added

- `cvx-kit/zod/core` and `cvx-kit/zod/classic/core` convert schemas without installing anything when imported. Importing only `kZodIds` from `cvx-kit/zod/core` is about 60 bytes; from `cvx-kit/zod` it was about 31 KB. The registry is the same object on every path.
- `installZod()` from `cvx-kit/zod/install` installs the `.toZod()` method when called, and can be called more than once. `cvx-kit/zod` and `cvx-kit/zod/classic` still install it when imported.
- The release checks build one consumer per export from the built package and from the packed tarball, with a size limit for each, and fail if server code contains React, TanStack DB or browser code, or if `KitScope` or `createKit` statically include the sync engine.

## [2.0.0-rc.17]

Fixes a lost write in rc.16 and what two applications found on it. All changes are in the experimental sync module.

### Fixed (experimental sync)

- rc.16 threw away a queued write when the user signed out and back in, or another user signed in and the first returned, without a page reload. The write had been stored on the device; its promise rejected with `VIEWER_UNCONFIRMED` and the server never received it. A stored write now belongs to its scope: a change of sign-in never removes it, and it is sent once when that scope is open again with a confirmed viewer. Only a write that is still held in memory, issued while the scope was opening, is rejected when the identity is replaced before it is stored.
- With a kit created with `scope: null` and opened at first render, rows stayed hidden while a confirmed `beforeScope` was running. Rows of a scope that is not purged show during that time, as in rc.15.
- A purged scope that opens again no longer reports `live` with no rows for a moment.
- With the registry, after the browser database is replaced under the page `KitScope` keeps the rows readable and `storageUnavailable` true until the app retries. rc.16 could clear them.

### Changed (experimental sync)

- `pauseReason` is `confirming` until the first connection attempt has finished, not `offline`, so an offline notice does not flash on every page load. It is `storage` when storage is unusable and `preparing` while a confirmed `beforeScope` runs.
- `pendingCount` and `pending` do not include a write that is still held in memory while a scope opens. Track the returned promise's `.stored` for that write.

## [2.0.0-rc.16]

Fixes the regressions two applications found on rc.15. All changes are in the experimental sync module.

### Changed (experimental sync)

- A write made while a confirmed scope is still opening (rows are showing, `canDeliver` is false) is accepted. rc.15 rejected it. Its prediction is shown, it is held in memory, and it is stored when the scope has opened; `.stored` resolves then, so a reload before that loses it. It is rejected if the scope fails to open, the scope changes, or a different identity is applied before it is stored.
- A write is only stored and sent under the identity that was applied when the app issued it.
- Write state has `pauseReason`: `none`, `offline`, `confirming`, `preparing`, `held`, `storage` or `scope`. `canDeliver` stays true while a write is being sent.
- Rejections for scope reasons carry a `code`: `KIT_SCOPE_UNAVAILABLE`, `VIEWER_UNCONFIRMED`, `SCOPE_PREPARATION_FAILED`, `SCOPE_RETIRED`.
- `pendingCount` can stay above zero for a moment after a write's promise resolves, until the stored record is removed.
- After a scope is purged and activated again, its `sync_engine` client id and sequence are kept, which the server needs to recognise repeated writes. A recorded refusal is kept too and hides that query's rows until the server answers it successfully.

### Fixed (experimental sync)

- With the registry, a scope purged before the page loaded stayed on `loading` and called `onError`. It now stays hidden until Convex confirms the viewer, runs `beforeScope` confirmed, and opens by itself if that activates it.
- `getWriteState()` and `getState()` return the same object until the state changes. With a `beforeScope`, rc.15 returned a new object on every call, and `useSyncExternalStore` threw React error 185.
- Mutation argument types accept Convex ids. rc.15 treated `Id<'table'>` as an object.
- `utils.close()` and `utils.release()` reject a held write at once.

## [2.0.0-rc.15]

Fixes what a run inside a real application and an interleaved timing run found on rc.14. All changes are in the experimental sync module.

### Changed (experimental sync)

- The sync engine and the IndexedDB adapter load in the background, started by `createKit` and `indexedDbAdapter()` alongside the connection. `kit.collection()` still returns a real TanStack DB collection at once.
- A collection's Convex query is sent when something first reads or subscribes to it, in the same batch as plain hooks, paginated queries included. A declared collection nothing reads does not subscribe, and one with no subscribers is released after five minutes. rc.14 subscribed every declared collection when the scope opened and sent paginated queries late.
- `live` means the current viewer's rows from the server are showing. Rows no longer wait for `beforeScope` to finish or for storage to be ready. Whether writes can be sent is `canDeliver` in write state; `await kit.setScope(scope)` resolves when the scope is fully open. `flushWrites()` still rejects while the scope is being confirmed.
- Write state: `online` now only says whether the connection is up. It no longer turns false during a token refresh for the same viewer or while a write is being sent. `canDeliver` is new.
- With the registry, the kit reads once, when a scope opens, whether that scope has been purged; a purged scope shows no rows. A purge by another tab after that reaches this tab by the cross-tab message: until it arrives new rows of the same viewer can still appear, as rows already on screen always could. Nothing is saved or sent for a purged scope.
- Measured against plain hooks in a production bundle (Chromium, registry on): with a backend that answers at once the kit authenticates and shows rows about 30 ms later, because TanStack DB and the collection shell load with the page. At a 20 ms round trip saved rows appear about 9 ms after hooks' rows and live rows about 20 ms after. At 50 ms and 80 ms saved rows appear 40 ms and 85 ms sooner than hooks' rows, and live rows about 8 ms later.

### Fixed (experimental sync)

- A row read from a collection can be passed as mutation arguments. Fields TanStack DB adds, such as `$collectionId`, are removed from the arguments; rc.14 sent them and Convex rejected the call.
- Saved rows are no longer shown after rows from the server have arrived.
- `hasMore` no longer changes briefly while a paginated collection opens.
- `KitScope` calls `onError` once when `beforeScope` rejects.

## [2.0.0-rc.14]

Fixes a security defect present in rc.13 and what one application found on it. All changes are in the experimental sync module.

### Security

- rc.13 could send a queued write unauthenticated. While the first Convex token was still being fetched, a query the server answered without authentication made the kit treat the session as confirmed. The kit then replaced the scope's saved rows with that answer, cleared a recorded refusal and handed queued writes to Convex; if the token fetch returned nothing, they went out with no identity. A kit with a string scope on a Convex client now treats the session as confirmed only when a token has been applied and the server has confirmed that identity. Until then nothing is saved, no refusal is cleared, `beforeScope` is not called confirmed and no write is sent.
- Breaking: an app with no authentication must pass `auth: false` to `createKit` or `kitCollection`. Without it, a kit on a client that never authenticates shows saved rows only and sends nothing. `testKit` defaults to `auth: false`. A custom client that is not a Convex SDK client is unaffected: the host owns confirmation there.
- The scope the app passes is still trusted: take the scope and the Convex token from the same server session.

### Added (experimental sync)

- A mutation's returned promise has `.stored`, a promise that resolves once the write is stored on the device. The promise itself still resolves when the server confirms. Use `.stored` and write state for "saved on this device, not sent yet".
- Saved rows are also shown early when the kit is created on a client's first connection while its first token fetch is pending, with no identity applied and no query results held. A kit created with `scope: null` treats its first `setScope(scope)` as the initial scope under the same conditions; a failed or replaced first open ends that.

### Fixed (experimental sync)

- A write queued before confirmation could stay unsent after the session was confirmed, until a reload, when a token refresh overlapped the confirmed `beforeScope`.

## [2.0.0-rc.13]

Fixes what two applications found on rc.12, and queues writes made before the session is confirmed. All changes are in the experimental sync module.

### Changed (experimental sync)

- On a fresh page load (a kit created with a string `scope` on a Convex client that has never connected), a write made before Convex confirms the session is stored on the device and its prediction is shown, also offline. rc.12 rejected it. It is sent once Convex has confirmed the session and `beforeScope` has run confirmed. Until then write state reports `online: false` with the queued entries. If the session is refused, the prediction is hidden and the write stays stored in its scope for a later confirmed open. `scope: null`, and a scope opened on a connected client before its identity is confirmed, still reject at once and store nothing. `testKit({ confirmed: false })` and `fixture.confirm()` cover this in tests.
- That write is stored under the scope the app passed. If the app passes one viewer's scope while the Convex token belongs to another, it is sent as the other viewer. Take the initial scope from the same server session that issues the Convex token.
- `kit.purge()` rejects a waiting write with `WritesPurgedError` (`code: 'WRITES_PURGED'`), and only when the write was removed before it was handed to Convex. A write this tab already sent keeps its real result. When another tab may have sent it and the result is not available, the error is `WriteOutcomeUnknownError` (`code: 'WRITE_OUTCOME_UNKNOWN'`). `ScopeRetiredError` has `code: 'SCOPE_RETIRED'`.
- `activate(scope)` on a scope that is active and not retired changes nothing, so several tabs of one viewer can use the registry recipe and all of them can write. rc.12 let only the last-opened tab write.
- With the registry, a browser database deleted or upgraded under the page is reported to `onError` when it happens, not at the next write. A write refused on the old session rejects with `SCOPE_RETIRED` and `storageReplaced: true` and must be submitted again after the retry.
- After `kit.close()` or `utils.close()`, subscribing a new live query to that collection throws.

### Fixed (experimental sync)

- A page whose session was confirmed within a few milliseconds of loading, as against a local backend, crashed with `Collection is closed` thrown from `useLiveQuery`. A collection between two sessions now reports loading.
- `kit.collection()` threw `The kit is closed or switching scope` while a scope was switching or its confirmed `beforeScope` was running. It returns the collection, which loads when the scope opens.
- A write already handed to Convex could be rejected to its caller as purged and still be applied.
- `beforeScope` could receive `confirmed: false` for a scope change of an already confirmed viewer while the connection was resynchronising.
- A collection could report ready with no rows for one frame on a first visit with an asynchronous `beforeScope`.

## [2.0.0-rc.12]

Fixes the regressions two applications found on rc.11, and what three reviews found on the fixes. All changes are in the experimental sync module.

### Security

- Leaving a scope by `setScope(null)`, a change of scope or `purge()` clears its rows from the collection and from every live query on it, whatever state the session was in. rc.11 kept them after the browser database was replaced under the page.
- A scope opened before Convex has confirmed its identity rejects mutations at once and stores nothing. rc.11 did this only on a fresh page load.

### Changed (experimental sync)

- An accepted write's promise outlives the session that made it. `setScope(null)` or a change of scope no longer rejects it; when the scope opens again the write is sent once and the caller gets its result. The promise does not survive a page reload.
- `kit.close()`, and `utils.close()` on a standalone `kitCollection`, reject writes that are stored but not yet sent with `error.code === 'WRITE_STORED_ON_CLOSE'`. The write stays stored and is sent on the next open: do not submit it again.
- A purge of a scope rejects the waiting writes of that scope with `ScopeRetiredError`.
- A result from Convex settles the caller at once; recording it in storage is retried separately.
- Several `KitScope` components with the same `identity` and `scope` on one kit share one open scope, which goes pending when the last one unmounts. Components that disagree stay pending and call `onError`.
- `KitScope` calls `onError` when its open scope is purged by another tab or its storage is replaced. It does not reopen by itself: retry with `kit.setScope(scope)`. After a storage replacement rows stay readable as stale and `storageUnavailable` is true.
- A `setScope` for the scope that is already being prepared joins that preparation. Do not await the kit's lifecycle methods inside `beforeScope`.
- `openedScopeRegistry` accepts a promised adapter.

### Fixed (experimental sync)

- An asynchronous `beforeScope` left most warm reloads on `loading` with no rows.
- After a purged scope was opened again, the collection had its rows but live queries on it stayed empty until a reload.
- A paginated collection subscribed again when its scope opened and was live one round trip late.
- `beforeScope` was not called with `confirmed: true` for a session opened by `setScope` or by a `KitScope` that remounted while auth was loading. `KitScope` no longer closes the scope on a remount in the same tick.
- An inline `onError` made `KitScope` call `setScope` on every render.
- With the registry, a database deleted under the page left writes failing with `Collection is closed` after the documented retry.

## [2.0.0-rc.11]

Fixes what one application found on rc.10 when its scope changes while the user stays signed in, and a cross-tab gap two reviews found. All changes are in the experimental sync module.

### Security

- After another tab purges a scope and activates it again, an older tab can no longer write into it. Every durable effect of a session opened through `openedScopeRegistry` checks, inside its storage transaction, that the scope has not been retired since the session opened; a write is handed to Convex only under that check. rc.10 relied on the cross-tab message, which can arrive late.

### Changed (experimental sync)

- A custom adapter used with `openedScopeRegistry` must provide `withScopeEpoch(scope, epoch)`. The four built-in adapters do.
- `KitScope` no longer throws a failed open into render. It takes `onError`; without it the failure is logged in development only and the scope stays pending until a prop or auth change. Pass `onError` in production and retry with `kit.setScope(scope)`.
- `beforeScope` is called a second time with `confirmed: true` when a fresh-load scope becomes confirmed, so one callback is enough for cleanup. Saved rows and queued predictions stay shown while it runs.
- A session opened through the registry stops for good when its database is deleted or upgraded under the page. `registry.activate(scope)` then `kit.setScope(scope)`, or a `setScope` whose `beforeScope` activates, reopens the same kit without a reload. `retryPersistence()` does not.

### Fixed (experimental sync)

- A scope that was purged can be opened again in the same page after `activate(scope)`. rc.10 rejected with `ScopeRetiredError`, which broke grants that change and change back.
- A fresh-load scope that was purged in an earlier page load reopens once confirmed. rc.10 left its collections closed or loading.
- With `serverLedger`, a deleted database no longer fails every write with `Server ledger sequence exhausted`; the scope gets a new client id.
- A `setScope` issued after Convex had confirmed passed `confirmed: false` to `beforeScope`.
- Sign-out no longer shows one `error` state before `loading`.

## [2.0.0-rc.10]

Fixes what two applications found on rc.9: the sign-in gate removed the faster reload, and a pending kit could show the previous viewer's rows. All changes are in the experimental sync module.

### Security

- After a kit has had a scope, leaving it empties its collections at once, and they stay empty and not `live` until the next scope opens. rc.9 showed the Convex client's cached rows of the previous viewer in a pending kit.
- A scope opened after another one publishes a subscription's value only once Convex has confirmed the current identity. Opening the new viewer's scope too early no longer shows the previous viewer's rows.
- The fresh-load path below trusts the scope the app passes. If the scope names one viewer and the Convex token belongs to another, the first viewer's saved rows are shown, their queued writes are sent under the other identity, and their saved rows are overwritten. Take the initial scope from the same server session that issues the Convex token. The `sync_engine` table does not reject such a write.

### Added (experimental sync)

- Fresh-load path: a kit created with a string `scope` on a Convex client that has never connected shows that scope's saved rows and queued predictions before Convex confirms the session, also offline. Nothing is saved, no refusal is cleared and no write is sent until Convex confirms; new mutations reject until then. A server refusal clears the rows. `KitScope` keeps a matching initial scope while auth is loading.
- `KitScope` takes `identity`. A `scope` change with the same `identity` switches at once; an `identity` change waits for a new confirmation. `identity` must include the organisation and change in the same render as `scope`. A development warning appears when it stays pending while authenticated.
- `adapter` may be a promise: `createKit({ adapter: indexedDbAdapter() })` needs no top-level `await` and touches no storage until a collection is used, so it can be constructed during server rendering.
- `beforeScope(scope, { confirmed })` on `createKit` runs before a scope's storage, channel and rows open; a rejection prevents opening. `confirmed` is false on the fresh-load path: do not delete other viewers' data then. It must not call the kit's lifecycle methods. A `setScope` or `close` issued meanwhile supersedes it.
- Write state has `storageUnavailable`.

### Changed (experimental sync)

- The kit keeps its Convex subscription when a scope opens, so live rows arrive no later than with a plain hook. rc.9 subscribed again and lost one round trip.
- `setScope` checks that storage is usable before it resolves. When a change of scope fails, the kit stays closed until a later `setScope` succeeds. When a check of the current scope fails, rows stay readable and writes reject.

### Fixed (experimental sync)

- The browser adapter reopens its database after it was deleted or upgraded under the page. rc.9 rejected every write until a reload.
- A rejected adapter promise no longer surfaces as an unhandled rejection.

## [2.0.0-rc.9]

Fixes what two applications found on rc.8 and what four independent reviews found after it. All changes are in the experimental sync module.

### Security

- `scope` accepts `null`, meaning the viewer is not confirmed yet. Under `null` the kit never opens the supplied adapter or channel: nothing is saved or restored, no refusal is cleared, no queued write is sent or retired, and mutations reject locally. Live rows still render. Open a string scope only after Convex has confirmed that viewer. The kit cannot detect a user switch whose token is still being fetched, so on a client that stays alive, set `null` before starting a sign-out or a user or organisation switch.
- A cached value from before a reconnect, an unconfirmed identity or a native optimistic update is no longer treated as server data. Such a value could be saved, clear a recorded refusal, or confirm another tab's write.
- If the installed Convex client lacks the internals the kit reads to tell fresh data from cached data, the kit saves nothing and one-shot reads reject. Live rows still render.

### Added (experimental sync)

- `kit.setScope(scope | null)` switches a module-level kit to another viewer in place. Collection objects and live queries built on them stay valid. The previous viewer's rows and pending write payloads leave the collections at once; their saved rows and queued writes stay in their own scope and resume if it reopens. The last call wins. A switch that fails on storage stays closed, and the next `setScope` retries.
- `KitScope` from `cvx-kit/react`: `<KitScope kit={kit} scope={user ? user.id : null} />` under `ConvexProviderWithAuth` drives `setScope` from `useConvexAuth()`. It opens the scope only after Convex confirms, and after the value changes it waits for a new confirmation. For a user or organisation change without sign-out the app must pass a new `fetchAccessToken` function, or the scope stays pending.
- `openedScopeRegistry` and `purgeOtherScopes({ keep })` remove other viewers' saved data on sign-in and report `{ purged, superseded }`.
- `scopeFirst` puts a tenant column first in the `sync_engine` index, with matching cleanup.
- `testKit` supports `loading`, `error`, `scope: null` and `setScope`.

### Changed (experimental sync)

- A failing query no longer holds the write queue. Only a mutation refused because the session is not authenticated holds writes; rc.8 held every write of the scope when one collection's query failed.
- Native `useMutation(...).withOptimisticUpdate` on the same Convex client works alongside kit collections. The kit defers saving rows while a native mutation is in flight.
- Closing the Convex client cancels pending one-shot reads; a result that arrives in the same tick as the close is dropped.
- Saved pages of a paginated collection are restored in parallel, at most 16 at a time.

### Fixed (experimental sync)

- A collection no longer reports ready with no rows for a moment before its first rows appear.
- `utils.refresh()` and one-shot reads settle after a reconnect when the data did not change, and on a query the app already subscribes to.
- A refusal that arrives just before the client closes is recorded for `ConvexClient` as well as `ConvexReactClient`.
- Closing the client releases the kit's subscriptions; a second close does not report failures again.
- A hold written by an older version stays in place until `resumeWrites()`.
- The lint plugin recognises `sync_engine` table declarations.

## [2.0.0-rc.8]

Fixes what two applications found when they moved real screens onto rc.7's `kitCollection`. All changes are in the experimental sync module.

### Security

- Saved rows are now cleared on any error the server returns for a collection's query, including the kit's own `UNAUTHENTICATED` and an app's `NOT_FOUND`. rc.7 only recognised four error codes, so a signed-out browser could keep showing saved rows and restore them offline. Being offline, a transport failure or a closed client still keeps saved rows as stale. `isRefusal(error)` on `createKit` or `kitCollection` overrides the rule.

### Changed (experimental sync)

- A paginated collection loads one live page after another with the previous page's cursor, as Convex's own client does. rc.7 asked for one larger first page and stopped at the endpoint's page limit.
- A repeated write is signalled by `ConvexError({ _sync: 'already-applied', clientId, seq })`, which the client treats as confirmation. A wrapped mutation keeps its own return type; rc.7 changed it to a union. Apps must not throw that shape themselves.
- The hold a tab keeps on a write it is sending is 5 seconds, renewed every 1.5 seconds. A reloaded tab no longer waits for its previous session's hold.
- A server error that is temporary, such as an internal error, also clears that query's saved rows. Exempt known codes with `isRefusal`.

### Added (experimental sync)

- `cvx-kit/sync/server` fits kit apps: `syncEngineMutation` accepts plain, kit, Effect and auth builders and `k.strictObject` args; `syncEngineKTable` registers with the relations; `syncEngineRules` supplies the own-row policy for deny-by-default writers; extra columns such as a tenant id can be added and are filled from trusted context. `applySyncEngineEffect` in `cvx-kit/effect` wraps an Effect command.
- `key: (result) => result.id` on a mutation says where the created row's key is, and `matches(serverRow, predictedRow)` ties a pending create to its server row.
- `clearFailed()`. `discardWrite` now also removes a rejected write. Rejected writes are kept on the device for seven days, up to the newest 100.
- `utils.release()` releases one collection before its scope closes.
- `cvx-kit/sync/testing`: `testKit` gives collections fed from supplied rows that record mutation calls, for component tests.
- `lastKnownScope` stores the scope a viewer last had on this device, to open before the network answers. The reference states what this exposes.

### Fixed (experimental sync)

- A write queued offline is shown again after an offline reload.
- A created row is no longer shown twice when the mutation returns an object.
- While a create is unconfirmed, other new rows keep arriving; rc.7 briefly held them back.
- Read and write state report offline when the browser does.
- `utils.subscribeState` and `utils.getState` can be passed unbound to `useSyncExternalStore`.

### Limits

- Unchanged from rc.7: experimental; proven in headless Chromium and Node; the Expo adapter is tested against a stand-in; Firefox and Safari were not run.
- Two users creating identical rows at the same moment can be matched to the wrong pending create until its result arrives. Use `matches` with a unique field to avoid it.

## [2.0.0-rc.7]

Rebuilds the experimental local-first module around one constructor, `kitCollection`. This breaks the rc.6 `cvx-kit/sync` API. Nothing outside the sync module changes, except that three rc.6 exports of `cvx-kit/querying` are removed.

### Breaking (experimental sync)

- `kitCollection({ id, client, query, mutations, queries, adapter, scope })` replaces `createSync` and `sync.one`, `sync.list`, `sync.paginated`, `sync.grid` and `sync.mutation`. It returns a real TanStack DB collection fed by an ordinary Convex query, with typed `mutations`, `queries` and `loadMore()`. `createKit({ client, adapter, scope })` sets the shared options once.
- Mutations are the app's ordinary Convex mutations, declared on the collection. A prediction is written on the collection as `optimistic(args, tx)`. The kit adds nothing on the server for this.
- `browseQuery`, `tableMutation`, `syncReceipts`, the generated manifest and the `cvx-kit-sync-manifest` CLI are removed.
- Adapters are renamed `memoryAdapter`, `indexedDbAdapter`, `nodeAdapter` and `expoAdapter`.
- The grid is removed. A paginated query takes `pageSize` and grows with `loadMore()`.

### Added (experimental)

- Every declared mutation is queued on the device. A write that was never sent is replayed after a reload or reconnect.
- `cvx-kit/sync/server`: an optional `sync_engine` table and a wrapper for the app's own mutation builder. With `serverLedger: true` the client numbers each write and the server skips the ones it already applied, so a write runs exactly once across a reload. It costs one read and one write per mutation.
- Write state is observable (`getWriteState`, `subscribeWrites`), with `retryWrite`, `discardWrite` and an `onUncertain` callback.

### Limits

- Without the `sync_engine` table, a write that was in flight at a crash or reload is not re-sent on its own. It is dropped if fresh data shows it landed; otherwise it is held as uncertain for the app to retry or discard.
- With the table, exactly-once holds while the device's row exists. Its cleanup age must exceed the longest offline period the app supports.
- If a mutation's arguments change while old writes are queued on devices, the app must purge or migrate them.
- Experimental. Proven in headless Chromium and Node. The Expo adapter is tested against a stand-in for `expo-sqlite`, not on a device. Firefox and Safari were not run.

## [2.0.0-rc.6]

Adds an experimental local-first client, `cvx-kit/sync`, and two server constructors it builds on. Nothing existing changes behaviour. Server entries do not load any of it.

### Added (experimental)

- `cvx-kit/sync`: screens read local TanStack DB collections. Saved results show first from device storage, and Convex subscriptions keep the same collections current. Reads are `sync.one`, `sync.list`, `sync.paginated` and `sync.grid`, each called as `(ref, args, options?)`. It needs the optional peers `@tanstack/db` and `@tanstack/convex-db-collection`.
- Storage drivers: `cvx-kit/sync/browser` (IndexedDB), `cvx-kit/sync/node` (Node SQLite), `cvx-kit/sync/expo` and `cvx-kit/sync/sqlite` (any async SQLite handle). `cvx-kit/sync/auto` picks one by platform. Memory is the default.
- `browseQuery` in `cvx-kit/querying`: a server-owned paginated list over one table with fixed index, order, projection and filter contract. A saved broader result can answer a narrower filter on the client.
- `tableMutation` and `syncReceipts` in `cvx-kit/querying`: a server-owned insert, patch or remove on one table. The client predicts its effect, so `sync.mutation(ref, args)` updates local collections at once. Each write carries a key and the server stores a receipt in the same transaction, so a retry returns the stored result.
- Offline queue: `tableMutation` writes made offline are saved on the device and replayed in order on reconnect.
- `cvx-kit-sync-manifest`: generates the client manifest for `browseQuery` and `tableMutation` definitions, with `--check`.

### Limits

- Experimental. The API may change before it is stable.
- Proven in headless Chromium and Node. The Expo driver is tested against a stand-in for `expo-sqlite`, not on a device. Firefox and Safari were not run.
- A refused query clears and deletes its saved result. Saved rows are shown before the server confirms them and do not prove current access.
- Grids do not show pending writes. No replay while the app is closed.

## [2.0.0-rc.5]

Cursors are cheaper to issue. Cursors issued by an earlier version stop opening, so clients restart pagination once after the upgrade.

### Changed

- Pagination cursors are sealed with Web Crypto: HKDF-SHA-256 derived keys, an HMAC-SHA-256 tag over the bound request and the payload, and AES-256-CTR keyed off the tag. `@noble/ciphers` is no longer a dependency. Tokens carry wire version `2`. A token in an earlier format is rejected with `CursorError`.
- `querying.cursorCodec(ctx, options)`: `seal` and `open` return promises. Await them.
- A child page that is complete returns `continueCursor: ""`. It returned a sealed token. An empty string sent back as a cursor is rejected with `CursorError` before anything is read. Root pages, and child pages that are not complete, still return sealed cursors.

### Added

- `CVX_QUERY_CURSOR_SECRET`: one variable configures cursors. It is exactly 64 hexadecimal characters (32 random bytes). Anything else throws `CursorConfigurationError`.
- `CVX_QUERY_CURSOR_KEYS_JSON` and `CVX_QUERY_CURSOR_CURRENT_KEY_ID` remain for rotation and win when present. Key values may be 64 or 128 hexadecimal characters, so existing keys stay valid. To rotate away from a single secret, list it under the key ID `default`.

### Performance

- A page of 25 rows with their relations issues 1 seal instead of 26, and the request part of what a cursor is bound to is encoded once per request.
- Measured on a local Convex backend with 10,000 rows, 1,000 requests per case, p50: 25 rows with relations 12.1 to 8.8 ms (hand-written Convex: 4.9 ms); 10 rows 8.2 to 6.1 ms; 1 row 5.2 to 4.3 ms; a request that reads nothing 2.3 to 1.8 ms. p99 at 25 rows: 16.5 to 12.2 ms.
- Checking the size of a value made only of ASCII strings no longer allocates a buffer per string.
- Code that imports querying bundles about 14 KB smaller.

### Docs

- `verifyRelations(relations)` in the schema module is the documented default for catching a relation mistake at push.

## [2.0.0-rc.4]

### Changed

- `defineRelations(tables, declare)` returns at once. The `declare` callback, the table name checks and the relation structure checks run once, on the registry's first use. A mistake that threw at declaration now throws on first use, with the same message, and again on every later use. Side effects in the callback run later.
- First use is any read of the registry: registering a function with eager validators, Convex exporting the args or returns of a function with getter validators, a registry helper, or `verifyRelations`. Reading a kit table's `.table` (as `defineSchema` does) also initializes the registries already declared for that table.
- A registry used only inside handler bodies, in an app whose schema module does not import it, fails on the first call instead of at push. Call `verifyRelations(relations)` in the schema module or in a test.
- Reading a registry from inside its own `declare` callback throws.
- `convexPaginationOptions()` requires `numItems` to be an integer of at least 1. It accepted any number.

### Added

- `convexPaginationOptions({ maxItems })` caps `numItems`.
- `asId(table, value)` accepts `string | undefined` and throws for `undefined`.

### Fixed

- Codemod: with `--write`, a report points at the line in the written file. It pointed at the line before the write.
- Codemod: a mask called on a schema from a package the run cannot prove is `k` is reported as `zod-foreign-schema`, once. It was reported as `unproven-mask`.

### Performance

- Module load with getter validators is about 20% faster on the bench app (6.81 to 5.38 ms) because the relation registry is built on first use. Load plus the first call that uses relations is unchanged (12.3 ms). Eager validators are unchanged.
- The app-load bundle budget is 261 KB (rc.2: 260 KB); the measured bundle is 260.1 KB.

## [2.0.0-rc.3]

Codemod only; the kit is unchanged from rc.2.

### Fixed

- Codemod: a Zod schema from a package the run cannot prove is `k` is left in place and reported as `zod-foreign-schema`, and the object, contract, function and shared locals around it are rewritten. In rc.2 one such field held the whole contract statement and its file, while the files using the contract were still rewritten and failed to compile at lines the report did not name. Replace the reported field with a local `k` schema (for pagination options, `convexPaginationOptions()`); no rerun is needed.

## [2.0.0-rc.2]

From the full reviews both consumer apps wrote on rc.1.

### Fixed

- A non-primitive `.default(value)` or `.catch(value)` returned the same instance on every parse, so one caller's mutation showed up in later parses. Plain objects and arrays are now copied on every fill, in `parse`, object fields, table inserts and function arguments.
- A field that is not a `k` schema (a Zod schema, a string) throws when the schema is declared and names the field. It used to overflow the stack at parse.
- `pick`, `omit`, `required` and `partial(...keys)` throw at definition for a key the object does not have.
- A number bound of `NaN` throws at definition.
- An array's length bound is checked before its elements.
- `k.enum(['a', 'a'])` exports the literal once.
- `toZod` carries the `k.record` key rule in both entries.
- A `KValidationError` thrown by an application `parse` is named `KValidationError` and has a stack. Failures at kit boundaries stay without frames.
- Codemod: a Zod schema from a package the run cannot prove is `k` is reported as `zod-foreign-schema` when used as `args` or `returns` (directly, through a local alias or inside a field map), and holds the object it is a field of. It used to be rewritten around, which did not compile. The report covers only positions that become `k` (a migrated function's `args` or `returns`, a contract entry, a field of a rewritten object), one entry per property, and those sites are not counted as declarations left.
- Codemod: a mask after `.shape.<field>`, `.element` or `.unwrap()` is rewritten; a mask constant whose every use was rewritten is removed unless it is exported or used as a type.
- Codemod: explicit table type arguments written as `typeof keys` become `(typeof keys)[number]`.
- Codemod: a private helper typed `T extends z.ZodType` is rewritten to `AnyKSchema` when every caller passes a rewritten schema and its body uses only members `k` has.
- Codemod: `z.literal([...])` of strings becomes `k.enum([...])`; a factory called with a params object is held as `factory-params`; an async `refine` is held as `refine-async`.
- Codemod: an unknown option or a missing path exits 1.

### Changed

- `refine` passes on any truthy return, as `k.custom` and Zod do. A returned promise fails with "A refinement must be synchronous".
- String `min`, `max` and `length` count Unicode code points, as Zod 4 and JSON Schema do. They counted UTF-16 units, so `'😀'` failed `.max(1)`.
- Codemod report codes renamed where they named the wrong thing (`.readonly()`, `z.preprocess`, `.catchall()`, `z.file()`, `z.templateLiteral`). Every code carries a one-sentence fix in the JSON report and the summary.
- The `zod/mini` interop entry pulls 83,324 bytes of Zod (rc.1: 79,065); the added bytes are Zod's tuple and never constructors.
- The app-load bundle budget is 260 KB (rc.1: 255 KB); the measured bundle is 259.4 KB with the new forms.

### Added

- `.default(() => value)` and `.catch(() => value)`: the function is called on every fill. JSON Schema carries no `default` for a factory.
- `k.ipv4()`, `k.ipv6()`, `k.uuid()` and the matching string methods, accepting what Zod 4's constructors accept.
- Number `.gt()`, `.lt()` and `.multipleOf()`.
- `k.never()`.
- `k.tuple([a, b])`, `k.tuple([a], rest)` and `.rest(schema)`. Convex stores an array and checks each element against the union of the members; the kit checks position and length. Optional positions are not supported.
- `toJsonSchema(schema, { unknownKeys: 'parse' })` publishes what application `parse` accepts: a plain object allows extra keys. The default output is unchanged.
- `asId(table, value)` in `cvx-kit/test`, `componentResult(schema)` in `cvx-kit/contracts`, and `convexPaginationOptions()` in `cvx-kit/table`.
- Codemod: mappings for all of the above, a table callback with local declarations is rewritten in place, and informational codes `iso-datetime-offset`, `normalise-before-check`, `union-member-order` and `record-key-rule` mark rewrites whose behaviour differs from Zod.

### Not in this release

- Recursive schemas. Convex validators cannot be recursive; a depth-bounded form changes what is accepted at the cut-off and an unbounded one stores as `v.any()`.

## [2.0.0-rc.1]

### Fixed

- `toZod` carries email and URL formats into JSON Schema in the Mini and classic entries without changing parsing.
- `domain-file-responsibilities` allows `zod/mini` and `zod/v4-mini` wherever it allows Zod.
- Migration guide: the oRPC OpenAPI example uses `converters` and handles routes with no input in its schema guard.
- Codemod: a contract declared with a callback (`defineDomainContract(() => ({ … }))`) is understood, and a schema reached across files through a re-export alias, destructuring or a member path (`contract.commands.create.input`) is known to be `k` after the run. Type helpers, `zodToConvex` and masks on such schemas are rewritten.
- Codemod: a mask held in a constant (`const scoped = { tenant: true } as const`) becomes a key list; `result: z.void()` in a contract becomes `k.void()`; `z.enum(list.map(…))` is rewritten and listed as `enum-runtime-checked`.
- Codemod: a call on a JavaScript global (`Object.keys(schema.shape)`) is no longer reported as a schema consumer, and an import from `cvx-kit/zod-table` is never left behind without a report (`paginated` moves to `cvx-kit/table`).

On one consumer app's pre-migration source the codemod now rewrites 96.7% of declarations (beta.8: 94.1%).

## [2.0.0-beta.8]

### Added

- `cvx-kit/zod/classic` exports `toZod(schema)` with classic Zod types and chain methods, using named constructors so bundlers can remove unused Zod exports and non-English locales: 219 KB of Zod in a one-field bundle, against 772 KB for the namespace option and 79 KB for the `zod/mini` form.

### Changed

- `toZod(schema, { zod })` from `cvx-kit/zod` is deprecated in favour of the classic entry: passing the namespace keeps all of Zod in the bundle. The option remains supported, and `.toZod()` still returns Mini output.

### Fixed

Regressions in beta.7, found by trials in two production applications:

- `k.enum(values)` infers again when `values` is a type parameter of the calling function. The conditional return type added with the object form stayed deferred there, so the enum was not assignable to a schema.
- A converted schema works with `z.toJSONSchema` again: an `.optional()` field made it throw, and a field with a refinement or a normaliser lost its type in output mode.
- Codemod: `z.enum(CONSTANT)` is rewritten again when the constant is a list of string literals, an object of string values or a string enum, declared in the file or imported from the run (through barrels, aliases and workspace packages). beta.7 held every enum that was not an inline literal.
- Codemod: a schema is reported as consumed by a third-party library only when the schema itself is passed. A parsed value (`expect(schema.parse(x))`), a schema used inside a callback (`Effect.gen(function* () { … })`) and assertion or logging calls no longer hold it.

On one consumer app's pre-migration source the codemod rewrites 94.1% of declarations (beta.6: 92.9%, beta.7: 49.2%).

Also fixed:

- `k.void()` works as a command or query contract result in Foundation and Effect registries: a handler may return nothing, `undefined` or `null`, and the client receives `null`.
- `k.enum` accepts a plain readonly string array, including a mapped one, and infers its element union.
- `k.enum` gives a separate message for an argument that is not a list or object, for empty values, and for a non-string value, naming its key or index.
- Codemod: report paths are correct when the project is reached through a symlink, and a `tsconfig.json` whose `extends` is not installed no longer stops relative imports from resolving.

## [2.0.0-beta.7]

Closes the defects trials in two production applications found on beta.6, and the findings of an independent review of beta.4–beta.6.

### Breaking for an app on beta.6

- `pick`, `omit`, `partial` and `required` throw a `TypeError` at definition when given a Zod-style mask object (`{ a: true }`). Before, the mask was read as options: `pick` returned an empty object, `omit` omitted nothing, and `partial` / `required` changed every field. Pass keys: `.pick('a')`.
- `k.int64()` bounds throw at definition unless they are a bigint or a safe integer (`.min(1.5)`, `.min(NaN)` and `.min('0')` were accepted).
- `k.enum` throws at definition for a string, an empty list or a non-string value. `k.enum('abc')` used to build an enum of the three characters.
- `decodeContract` given a bare `k` schema resolves with issues instead of rejecting, as `kContract` does. Foundation commands and workflow contracts still throw the `VALIDATION` `ConvexError` with its issue paths. Effect registries are unchanged: a bare `k` failure still reaches the client as `VALIDATION`, and `kContract` remains the typed channel.
- `toZod` carries `refine`, `check`, `overwrite`, `transform` and `pipe`. A converted schema that accepted input the `k` schema rejects now rejects it too.
- Codemod: the `kept` file status means the file holds at least one Zod declaration left on purpose and listed. A file with only type references to external Zod is no longer `kept`. A held Zod chain that pipes into a rewritten schema fails the run (`held-pipe-to-k`).

### Added

- `partial('a', 'b')` makes only the named keys optional.
- `k.enum({ A: 'a', B: 'b' })`: an object of string values, the same schema as `k.enum(['a', 'b'])`.
- `k.void()` for the `returns` of a handler that returns nothing. It is `v.null()` on the wire and clients receive `null`.
- `k.int64()` bounds accept a safe-integer number and store it as a bigint.
- `toZod(schema, { zod })` builds a classic Zod schema with the namespace the caller passes. The kit still imports only `zod/mini`.
- Codemod: cross-file knowledge follows tsconfig path aliases and workspace packages, so tables and schemas imported through `@app/*` are recognised.
- Codemod: `zodToConvex(X)` on a rewritten schema becomes `X.validator`; `z.iso.datetime({ offset: true })`, `z.instanceof(ArrayBuffer)`, `z.void()` in a `returns` position, `z.enum(object)` with proven string values and `.normalize()` are rewritten; literal masks on imported tables and on `partial` / `required` become key lists.

### Fixed

- `TS2589` / `TS5114` where a query-engine handle was passed around or returned from a context function: the filter types recursed forever on an unresolved union validator. It did not depend on registry size.
- `TS2589` on long `.extend` chains: 40 chained calls check where about 33 failed.
- `k.custom(guard)` passes on any truthy guard result, as Zod does; it required exactly `true`.
- `toJsonSchema` output below `.catch` no longer bounds an integer whose catch value is returned unchecked.
- Codemod: a Zod schema that the same file passes to a third-party library (an oRPC builder, including a derived local builder and inline arguments) stays in Zod and is reported (`zod-consumer`). When the schema is rewritten in another file, the consumer site is reported with the `toZod` fix (`zod-consumer-import`). A package that imports only client entries of the kit is outside the migration.
- Codemod: `z.iso.datetime` / `z.iso.date` with other arguments, `z.void()` outside `returns`, `z.enum` of values not proven to be strings or with an options argument, and `.startsWith()` are held and reported instead of producing code that does not compile or validates differently.
- Codemod: a file that still calls `zid` keeps a working import (moved to `convex-helpers/server/zod4`); `convexToZod` and unreadable masks are reported; v1 entry names in string literals are reported, also in files with no Zod or kit import.
- Codemod: schema, builder and bridge references are resolved to their lexical binding, so a function-local schema or a builder reached through an object property, destructuring, a class field, a default export or a namespace import is still recognised, and a parameter that shadows an import is not mistaken for it.
- `toZod` skips a converted check or overwrite when its wrapped base failed, takes a default above a nested transform as parsed output, and no longer exposes a default hidden behind a transform through `.optional()`, all as `k` parse does.
- An async `k.custom` guard never passes and its rejection is contained; a mask placed before `{ dropChecks: true }` throws like any other mask.
- Codemod: a held table keeps its v1 form and its import instead of being half renamed; report paths no longer depend on the directory the run starts in; the package boundary is found from the file, not from the working directory.
- `--restore-strict` pairs objects by their binding, reports repeated field signatures it cannot pair (`strict-ambiguous`) instead of making the wrong object strict, ignores a parameter that shadows the namespace, and reports `k.strictObject(...).strip()`.
- The packed-components smoke waits for the approval callback on a deadline and stops early when the workflow fails.

### Known limits

- An object that embeds itself through `.extend` reaches `TS2590` at 16 levels; give one intermediate level an explicit type. A large inline `.extend` inside a union or array can reach it sooner; hoist it to a constant.
- `toZod` keeps three Zod behaviours: its number rejects `NaN` and `Infinity`, its `any` accepts `undefined`, and its union takes the first matching member.
- `toZod` does not support `.catch`.
- A field that shares the name and value type of an option of `pick` / `omit` / `partial` / `required` (for example a boolean field named `dropChecks`) reads as options, not as a mask.

## [2.0.0-beta.6]

### Added

- `k.email(message?)` and `k.url({ protocol?, hostname?, message? })`, also as `k.string().email()` / `.url()`: `invalid_format` issues, `format: 'email'` / `'uri'` in JSON Schema, carried by `toZod`. The email pattern is Zod 4's; a URL is what the WHATWG `URL` parser accepts.
- `k.custom<T>(guard?, message?)`, Zod's `z.custom<T>()`: natively `v.any()`, typed `T`, with the guard run at parse and at function boundaries.
- `k.int64()` bounds: `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, taking bigints and comparing exactly. Before, a bounded `z.bigint()` had no `k` form and the codemod's rewrite of it did not compile.

### Fixed

- Codemod: a bounded `z.bigint()` is rewritten to the new `k.int64()` bounds (it produced code that did not compile); `z.email()`, `z.url()` and `z.custom<T>()` are rewritten to `k.email()`, `k.url()` and `k.custom<T>()` instead of being reported.
- Codemod: a local binding named `z` that shadows the Zod import is no longer treated as Zod.
- Codemod: files of a workspace package that does not depend on `cvx-kit` are skipped and listed (`package-without-cvx-kit`); `--include-packages-without-kit` rewrites them anyway.
- Codemod: a second run reports files that still hold Zod as `mixed` or `kept` and counts only what that run rewrote; a table whose fields are a plain reference is no longer reported as `table-callback-complex`.
- Codemod: an import from `cvx-kit/zod-table` never survives; a `zid` still used by a statement left as Zod is reported as `zid-in-zod-statement`.
- Codemod: `z.infer` / `z.output` / `z.input` of a derived `k` schema (`.extend(...)`, `table.insertSchema`, …) is rewritten instead of reported as `type-helper-unknown`.

## [2.0.0-beta.5]

### Fixed

- `toJsonSchema` emits only the stronger of an inclusive and an exclusive bound on the same side, so `k.int().positive()` is `exclusiveMinimum: 0` without the default safe-range `minimum` beside it. A chain that used to combine `.safe()` with `.positive()` or `.negative()` therefore loses the redundant bound it emitted up to beta.3 (`minimum: -9007199254740991` beside `exclusiveMinimum: 0`); the accepted values are the same, but a pinned JSON Schema snapshot of such a field changes.
- `--restore-strict` pairs an object that moved within its file when exactly one leftover on each side has its field names, and no longer lists a strict object whose counterpart is already strict but declares its fields differently (in a constant, or renamed).

## [2.0.0-beta.4]

### Added

- `cvx-kit-codemod-v2 <paths> --restore-strict <git-ref>`: for apps migrated with an earlier beta's codemod, restores `k.strictObject` wherever the Zod source at the pre-migration ref was `z.strictObject` or `.strict()`. Dry run without `--write`; sites it cannot pair are listed.

### Fixed

- `toJsonSchema` of `k.int()` and `.int()` emits the safe range (`minimum`/`maximum`) that parse enforces since beta.3, as Zod does for `z.int()`; before, only `.safe()` emitted it, so removing a redundant `.safe()` changed the schema.
- `kVariantTable` rejected a `k.strictObject` branch as an object-level refinement, so a variant table migrated by the beta.3 codemod from `z.strictObject` branches threw at module load.

## [2.0.0-beta.3]

### Breaking since beta.2

- **If you migrated with the beta.0, beta.1 or beta.2 codemod:** it rewrote every `z.strictObject(...)` and `.strict()` to a plain `k.object(...)`, which was strict then. On beta.3 each of those strips unknown keys under an application `parse`, with no type error, and the source no longer says which ones were strict. Kit boundaries still reject, so only objects parsed directly are affected: validators of server functions, webhooks and other untrusted input outside the kit. Compare against your pre-migration branch and restore `k.strictObject` where the Zod source was strict.

- `k.int()` and `.int()` reject integers outside the safe range with `too_small` or `too_big`; non-integers report `not_integer`. `.safe()` remains available and is redundant on integers. `k.number()` is unchanged; use `.finite()` to reject NaN and infinities.
- Application `parse`, `safeParse` and Standard Schema `validate` strip unknown object keys instead of failing. Code that relied on `unrecognized_key` must add `.strict()` or use `k.strictObject`. Existing `.strip()` calls keep working and can be removed where they only restored Zod's parse behaviour. Plain objects accept class instances through their own enumerable properties. Function args and returns, table fields and writes, contracts, Effect command inputs, CRUD masks, filters and cursors keep rejecting unknown keys.
- The v2 codemod no longer adds `.strip()` to parsed objects or `.safe()` to integers. `z.strictObject` becomes `k.strictObject`, and `.strict()` stays. `--native-number-bounds` only controls the added `.finite()` on numbers. `--no-strip-parsed` is a deprecated no-op with a stderr notice. Already-migrated `k` code is left unchanged.
- Unchanged: the schemas a table derives (`insertSchema`, `updateSchema`, `commandInput`, `publicDto`, `dto()`, `tools`), `k.record`/`k.partialRecord` with literal keys and the kit's own published schemas (pagination options, CRUD inputs, approvals validators) are now `.strict()` objects, so a direct `parse` of them still rejects unknown keys. JSON Schema output is unchanged: a plain object still emits `additionalProperties: false`.
- The last unknown-key policy declared on a chain wins; in beta.2 `.strip().loose()` stripped.
- `k.int().safe('message')` no longer customises the range message, because `k.int()` reports the range itself; use `k.number().int('message')` or `k.number().safe('message')`.
- `toZod` converts a plain `k.object` to a stripping `z.object`; `.strict()` converts to `z.strictObject`.

### Added

- `.strict()` on objects and `k.strictObject(fields)`.
- In a `k.union`, application parse prefers a member that accepts every key of the value over an earlier member that would strip some.

## [Unreleased]

### Changed (experimental sync)

- Mutation replies expose `.stored`, a separate promise for durable admission, so offline screens can show “saved on this device” without waiting for server confirmation.
- Initial saved-row preview also accepts a native client's first open connection while its first token fetch is still pending, with no applied identity or cached results. Applied identity, current remote outcomes and reconnects exclude it. This tests current blank SDK state rather than lifetime history; a one-time matching initial designation separately gates preview and provisional admission. The host must still derive the initial scope from the same server session that issues the token: a write stored under scope A can be sent as B if the host supplies A with B's token.

These changes are planned as 2.0.0, a breaking release that removes Zod from the kit. Follow the [2.0 migration guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/migration-v2.md); the codemod in `tools/codemod-v2/` rewrites the mechanical call sites and reports the rest.

### Breaking

- Zod is removed from every core entry. Schemas are written with `k` (`cvx-kit`, `cvx-kit/k`), whose schemas carry plain native Convex validators. `zod` is now an optional peer, needed only for `cvx-kit/zod`.
- `cvx-kit/zod-table` is removed. `zodTable` is `kTable`, `zodVariantTable` is `kVariantTable`, and the table builders and types move to `cvx-kit/table` (also exported from `cvx-kit`). Fields are a plain object, not a callback, and ids are `k.id('table')`. `zid`, `jsonSafeZid`, `zodToConvex` and `convexToZod` are removed.
- `zodContract` is `kContract` (synchronous decoding) and `effectZodApiBuilder` is `effectApiBuilder`, one builder for `k` schemas and native validators.
- Validation failures raised by the kit are a `ConvexError` with data `{ code: 'VALIDATION', issues: [{ path, code, message }] }` (`KValidationError`), replacing `ConvexError({ ZodError })`. Structural arg failures raised by Convex keep Convex's error. `safeParse` returns `{ success, issues }` on failure, with no `.error`.
- `k.object` strips unknown keys during application parse, like `z.object`; `.strict()` rejects them. Kit boundaries remain strict. `catchall`, recursive schemas, tuples, `custom`/`instanceof`, `coerce`/`preprocess` and `meta` are not supported in 2.0.
- The kit no longer parses return values. Convex validates them against the output-side validator, so a handler that returns more fields than `returns` declares now fails; return `toPublicDto(row)`. A transforming `returns` schema is rejected, return refinements do not run, and `returns` must be a schema, not a plain field object.
- `k.record` with an enum, string literal or union-of-literals key builds an object with a closed native validator and one required field per value (v1's shape for `z.record(z.enum(...), v)`); a native record with literal keys is refused by Convex at push. `k.partialRecord` builds the optional-keys form. Other key kinds are a type error and throw at declaration. Object field names Convex refuses (leading `$`, empty, non-ASCII, over 1024 characters) throw when the validator is first built.
- `transform` and `pipe` are rejected on table fields and return shapes; `trim`, `toLowerCase`, `toUpperCase` and `overwrite` stay allowed everywhere. Refinements and checks are synchronous; `superRefine` becomes `check`.
- `insert`, `update`, `pick` and `omit` take string keys instead of `{ key: true }` masks. Table boundaries are accessors built on first read; an object spread copies them (building each), so `{ ...table, table: other }` replaces one member. Use `withFieldGroups` for field groups.
- Ids are branded on input: `k.input` keeps `Id<'table'>`.
- `k.number()` accepts `NaN` and infinities, as native `v.number()` does, and `int()` accepts only safe integers.
- Out-of-range search options fail with `VALIDATION` instead of `SearchError('SEARCH_OPTIONS_UNSUPPORTED')`.
- `AgentToolRecord.args` is a `k` schema; `approvalCallbackInput` is a `k` object and `approvalCallbackArgs` its native validator.
- `k.record` keys must satisfy Convex's record-key rule after normalisation (non-empty, at most 1024 characters, printable ASCII, not starting with `$` or `_`); others fail with `invalid_format` at that key.
- `k.timestamp()` accepts 1970-01-01T00:00:00.000Z through 9999-12-31T23:59:59.999Z; date conversions outside that range report an `invalid_value` issue instead of throwing.
- Containers passed to `k.enum`, `k.union`, `k.discriminatedUnion`, `k.record` and `refine` options are frozen at declaration, and an object's field map is frozen when `.shape` is first read; `withFieldGroups` copies and freezes its map. Mutating a shared array or field object afterwards throws.
- A `k.discriminatedUnion` whose options share a discriminator value throws when first used.
- `k.input` of `k.object({})` is `{ readonly [key: string]: never }`, so an empty input rejects extra properties at the type level.
- `pick`, `omit`, `extend` (including `extend({})`), `partial` and `required` on an object with object-level `refine`/`check`/`overwrite` throw at declaration instead of silently dropping them. Pass `{ dropChecks: true }` as the last argument to drop them, or `extend(fields, { keepChecks: true })` to keep them. The codemod reports such sites as `derive-drops-checks`.
- `k.object` parses class instances from their own enumerable properties into a plain object.

- `argumentFailure` (added in 0.2.0) no longer has a `'legacy'` policy. The default is `'validation'`, which throws `KValidationError` (`ConvexError({ code: 'VALIDATION', issues })`); `'declared'` and a function hook work as in 0.2.0. `zCustomFunctions` is `kCustomFunctions` in `cvx-kit/registration`.

### Added

- `createEffectFoundation({ argumentFailure })` applies the argument failure policy to Effect command, query and action `input` validation, including nested `exec`. By default a `k` input that fails reaches the client as `{ code: 'VALIDATION', issues }`; before, an API adapter with an `errors` projection reduced it to `UnknownFailure`. `'declared'` throws `INVALID_ARGUMENTS`.
- `cvx-kit/k`: `k` factories (including `k.isoDate()`, `k.isoDateTime()`, `k.timestamp()` and their input conversions), chain methods, `parse`/`safeParse`, `k.infer`/`k.input`/`k.output`, Standard Schema v1 on every schema, and `KValidationError`.
- `cvx-kit/table`: `kTable`, `createTable`, `tenantTable`, `kVariantTable` and the table types.
- `cvx-kit/registration`: `kCustomQuery`, `kCustomMutation`, `kCustomAction` and `rawFunctionArgs`.
- `cvx-kit/json-schema`: `toJsonSchema`, which renders ids as strings.
- `cvx-kit/zod`: `toZod(schema)` and `.toZod()`, a one-way conversion to Zod 4. The result is a `zod/mini` schema, so the entry bundles Zod's core and not the classic method API: about 152 KB with `k` (73 KB of it Zod), against 815 KB when it was built on classic Zod. Extend a result with `zod/mini` functions. An id converts to `z.string()` typed as the table's `Id`, and `kZodIds.get(schema)?.tableName` names its table; convex-helpers' `zodToConvex` reads such an id as a plain string.
- `withFieldGroups` in `cvx-kit/relations` and `AgentListArgs` in `cvx-kit/agent-tools`.
- A codemod, `npx cvx-kit-codemod-v2 <path…> [--write] [--report out.json]`, shipped in the package as the `cvx-kit-codemod-v2` bin (also `node tools/codemod-v2/index.mjs` from a checkout).
- The package ships `CHANGELOG.md` and the skill references (`skills/cvx-kit/references/*.md`, including this migration guide), so the docs match the installed version.

### Added (since 2.0.0-beta.0)

- Importing `cvx-kit/json-schema` makes every `k` schema implement Standard JSON Schema v1 (`~standard.jsonSchema.input/output({ target: 'draft-2020-12' | 'draft-07' })`), so libraries such as TanStack AI take `k` tool schemas directly. Without the import the property is absent and the converter stays out of the bundle. `toJsonSchema(schema, { refs: true })` emits repeated sub-schemas once under `$defs` (opt-in; default output unchanged).
- `k.partialRecord(key, value)`.
- `KCustomCtx<typeof builder>` (`cvx-kit/registration`, `cvx-kit`): the handler ctx of a `KCustomBuilder`, replacing convex-helpers' `ZCustomCtx`. `KCustomBuilder` is also exported from `cvx-kit`.
- `AnyKSchema` (a parameter type for any `k` schema) and `KRecordKey` from `cvx-kit/k`; `KCursorSchema` from `cvx-kit/querying`.
- Zod-parity members: `KArray.element`, `KObject.keyof()`, `KObject.required(...keys)`, `k.enum(...).exclude/extract/.enum`, number `.positive()`, `.negative()`, `.nonnegative()`, `.nonpositive()`, `.finite()`, `.safe()`, and `removeDefault()` (an alias of `unwrap()` on a default). The number checks leave the native validator unchanged; `toJsonSchema` and `toZod` describe them.
- `toJsonSchema(schema, { io: 'output' })` describes the output side.
- `.catch(fallback)` on every `k` schema, as Zod 4's `catch`: a value or `({ issues, input }) => value` replaces a value that fails. Its input-side native validator is `v.any()`, so the kit validates the whole value at a function boundary; table fields and `returns` reject it. `toZod` throws on it (not carried), and the codemod rewrites `.catch(...)` instead of reporting it.
- `k.object(...).loose()` and `k.looseObject(fields)`: parse keeps unknown keys (hardened like `.strip()`); the native validator stays the closed object v1 exported for `z.looseObject`. `k.jsonObject()`: a plain object of JSON values with any keys Convex accepts in an object value (`_id` included, no leading `$`), natively `v.any()`. The codemod rewrites `z.looseObject`, `.passthrough()` and `.loose()`.

- `transform` callbacks take the `check` context as a second parameter: `context.addIssue({ message, path?, code? })` fails the parse with those issues, at the transformed value's location, on every path (`parse`, `safeParse`, the function boundary, Standard Schema, Effect operation input). `k.NEVER` (typed `never`) is the value to return after adding an issue. One-parameter transforms are unchanged and get no context. The codemod rewrites a Zod transform whose `ctx.addIssue({ code: 'custom', message, path })` and `return z.NEVER` map directly, and reports `transform-issue` otherwise (it previously left such a unit on Zod as `unknown-factory`, or rewrote a non-custom `addIssue` without a report).

### Fixed (since 2.0.0-beta.0)

- Codemod: the keep marker accepts a reason (`// cvx-kit-codemod: keep-zod -- reason`); kit entry imports and renamed kit names are rewritten in every file, and moved names merge into an existing import of their module; a file importing `k` from `cvx-kit/k` is no longer skipped as a `k` conflict, so re-runs pick up the remaining Zod; `zCustomQuery`/`zCustomMutation`/`zCustomAction`/`ZCustomCtx` from convex-helpers become the `k` builders and `KCustomCtx`; the new number checks and `.check` are rewritten directly, and Zod-only chain spellings on `k` schemas and table members are rewritten, or reported (`unproven-mask`, `unproven-strict`) when the root cannot be proven; a type helper is rewritten only when its schema is known to be `k` (`type-helper-unknown` otherwise); objects that are parsed get `.strip()` by default (`--no-strip-parsed` to keep them strict) and are reported apart from boundary-only objects; table spreads are reported.
- An object spread of a table boundary (`{ ...table, table: other }`) keeps `schema`, `publicDto`, `storage` and the other lazy members, for `kTable`, `createTable`, `tenantTable` and `kVariantTable`.
- `k.object` rejected class instances with `expected object, received object`; see the plain-object entry above.
- `k.infer` of an object holding a `k.any()` field beside a defaulted field made the `any` field optional.
- `refine` with a type-guard predicate narrows the schema's type.
- A type-guard `refine` now narrows inside containers too: an array element, record value or union member, an object field wrapped in `.optional()`, `.nullable()` or `.default()`, derived objects, table documents and function `args` all see the narrowed type (it narrows the native validator's type, at the type level only).
- The relation index error (`No active index begins with or has a guarded prefix for "table.field"`) says when the table has no indexes in the running bundle (the module declaring them may not be imported) or lists the indexes it does have.
- `KValidationError` is built without stack frames, so a validation failure on a dev backend no longer prints kit-internal frames as if it were a crash. Other errors keep their stacks.
- `k.discriminatedUnion` accepts a discriminator that is a union of literals (`k.union([k.literal('a'), k.literal('b')])`), dispatching on each value. An unsupported discriminator, a missing key or a repeated value now throws at declaration, naming the key, the option index and what was found, instead of on first use.
- The error for a transforming `returns` schema names the field path that transforms and says what to declare instead.
- Check options read Zod 4's `error` key: `refine(fn, { error: '…' })` reported `Invalid input`. `error` is now a string alias of `message` in `refine` and in the message argument of `min`/`max`/`length`/`regex`/`int` and the number checks, which also accept an options object. A function-valued `error` is a type error and throws at declaration. The codemod rewrites inline `error:` to `message:`, reports `error-map` and the informational `check-options-by-reference`.
- Codemod: v1's number refusals are kept. `z.int()` and `z.number().int()` become `k.int().safe()` and `z.number()` becomes `k.number().finite()` (informational `int-safe-preserved`, `number-finite-preserved`); `--native-number-bounds` emits the bare forms and reports `int-no-longer-safe` / `number-now-accepts-nan`. The codemod prints its options with `--help`.
- `.catch` no longer opens holes in Convex's validation. It throws at declaration around a schema holding `k.id` at any depth (catch makes the value `v.any()` natively, and only Convex can check an id's table; `k.id(...).catch` is also a type error), on a discriminated-union option and on its discriminator field (catch the whole union instead). Three-argument `kVariantTable` and DTO extensions reject `catch` in branch fields, as ordinary table fields already did; a variant branch could store `v.any()`. A non-object given to a discriminated union is an `invalid_type` issue instead of a `TypeError`, also on the plan-only path at function boundaries.
- `toJsonSchema` and `.catch`: a caught object field is not required on the input side, and the output side emits the wrapped schema's shape without its checks, since the fallback is not validated.- Field and enum names that match `Object.prototype` members (`__proto__`, `constructor`, `toString`, `hasOwnProperty`) work everywhere: `k.object`, its derivations, finite-key records, `k.partialRecord`, `k.enum(...).enum`, both native validators, parse, JSON Schema, `toZod` and table projections build field maps with own properties, so `k.record(k.literal('__proto__'), v)` no longer loses its field. A discriminator missing from an option is no longer read through the prototype.
- `k.enum(...).extract(values)` follows the requested order at runtime, as its type and Zod 4 do; `exclude` keeps the source order.
- `k.discriminatedUnion` no longer reports a conflict when one option lists the same discriminator value twice (`k.union([k.literal('a'), k.enum(['a', 'b'])])`).
- `toPublicDto` threw `cannot project a 'jsonObject' schema` on a table with a `k.jsonObject()` public field; it now projects it (a stored non-object fails as `invalid_type`).
- `toJsonSchema` output follows what parse can produce: an optional field stays optional through a `transform` (`required` no longer lists it), a `pipe` drops the `nullable`/default declared before it, and on the input side a check after a normaliser is no longer promised (`toLowerCase().regex(...)` accepted `'AB'`; after `trim` only the lower length bound is kept). A property test checks, over about 45 schemas, that every value parse accepts validates against the input schema and every parsed output against the output schema.
- `k.jsonObject()` carries Convex's key rule into its JSON Schema (`propertyNames` pattern) and `toZod` for top-level keys; nested keys are checked by parse only.
- `pick`, `omit`, `extend`, `partial` and `required` keep the receiver's unknown-key policy, as Zod 4 does: a `.loose()` or `.strip()` object's derivations were strict, which silently changed what parse accepted.
- Codemod: safe-integer bounds are kept for `z.number().int(options)` (`k.number().int(options).safe()`) and for `.int()` on a binding proven to be a Zod number; `.int()` on an unproven value is reported as `unproven-int`. Objects derived from a `z.looseObject` or `z.strictObject` no longer get `.strip()` (the derivation keeps the policy in Zod and in `k`); one whose source cannot be seen is reported as the informational `derived-policy-unproven`. A type-only `k` import is promoted to a value import instead of leaving `k` undefined at runtime. `z.partialRecord` with a string key becomes `k.record` (Zod treats it as a record), with a finite literal key `k.partialRecord`, and other keys are reported as `partial-record-key`. With `--write`, a symlink whose real path is outside the given paths is skipped and listed in the report's `outsideRoots`. The run exits 1 when a file fails to parse (the report is still written), and a quoted glob or a missing path fails with a message that paths must be files or directories; `--help` documents exit codes.
- `src/k` typechecks without Node's typings (`KValidationError` read `Error.stackTraceLimit` through them), so `node scripts/bench-validators.mjs --flavors convex,k` reports `k`'s instantiations again.

### Changed

- The stored shape and indexes of every table are unchanged from 0.1.35, so no data migration is expected.
- `updateSchema` and `.partial()` no longer fill defaults, so a patch cannot overwrite stored values with defaults.
- `toPublicDto` re-checks structure only; it no longer re-runs normalisers on stored values.
- The `cvx-kit/oxlint` rules recognise `k`, `kTable`, `kVariantTable` and `cvx-kit/table`.
- Relation helpers are memoised and immutable, and no longer depend on a list of audited Zod versions.
- `min`, `max` and `length` reject `NaN`, and `.int()`/`k.int()` reject `NaN` and infinities; a bare `k.number()` still accepts both.
- Async `transform` and `overwrite` callbacks fail with an issue, as async `refine` and `check` do.
- `toZod` converts defaults to Zod's `prefault`, so they run through the rest of the chain as in `k`, and `partial()` fields carry no default.
- `toJsonSchema` keeps the strongest of repeated bounds, emits extra `regex` checks as `allOf` patterns, and bounds timestamps.
- With `skipConvexValidation`, the kit validates customization-declared args before the customization's `input` runs.
- Pagination budgets (`maximumRowsRead`, `maximumBytesRead`) and search `numItems` are safe integers, and the Effect CRUD list `id` is finite, as in 0.1.x.
- An Effect builder's registered return type is the handler's value when that satisfies `returns`, and the `returns` output otherwise.
- Getter-declared `args` and `returns` (`get args() { return ... }`) are the documented default: a call builds only the function it invokes (benchmark app load 8.37 ms with properties, 6.06 ms with getters). The property form stays supported. The v2 codemod writes getters for function definitions unless the value is a plain reference; `--no-getters` opts out.
- `toZod` converts `k.id` to `z.string()` typed as the table's `Id` instead of convex-helpers' `zid`; the table name is in the new `kZodIds` registry. convex-helpers' `zodToConvex` now reads a converted id as a string.

### Removed

- `cvx-kit/zod-table`, `zodTable`, `zodVariantTable`, `zid`, `jsonSafeZid`, `zodToConvex`, `convexToZod`, `zodContract`, `effectZodApiBuilder`, `EffectZodApiBuilder`, `TableBoundary`, `VariantBoundaryOptions` and `VariantTableBoundary`.
- `bun run bench:per-call` (added in 0.2.0, written against the Zod surface). `node scripts/bench-request.mjs` covers first and warm calls.
- The 0.2.0 lazy pagination helpers built on Zod (`lazyOptional`, recipe capture). `k` pagination boundaries allocate records only and build validators on first use.

### Fixed

- The `cvx-kit-codemod-v2` bin did nothing and exited 0 when run through its package symlink; it now resolves the script path.
- `toJsonSchema` of a `.strip()` object no longer emits `additionalProperties: false` on the input side, since such an object accepts unknown keys. The output side still does.

### Performance

- Argument-less `k` scalars carry a prebuilt native validator, and `paginationOpts` builds each selected field's operator schema on first use; selection errors are still raised at the call.
- Declaring schemas records a chain and builds nothing else; native validators and parse plans are built on first use, and a function whose schemas declare no checks, defaults or transforms does no validation work of its own. On the representative benchmark app (about 30 tables, relations, contracts and auth), a function module's bundle fell from 815.8 KB to 220.6 KB, its load time from 28.34 ms to 7.97 ms and its retained heap from 9.37 MB to 2.03 MB. On one consumer app's schema graph, declaring the schemas on import fell from 23.44 ms to 4.78 ms. See the [benchmark record](https://github.com/ImRLopezAG/cvx-kit/blob/main/docs/benchmarks/validators.md).
- `cvx-kit/zod` no longer pulls classic Zod or convex-helpers into a bundle: `k` plus the interop entry fell from 237.4 KB (157.1 KB of Zod) to 152.2 KB (72.7 KB of Zod).
- The built-in `queryErrors` and `argumentErrors` contracts are marked pure, so a module that does not read one drops it (about 0.8 KB of kit code in the benchmark app's function module).

## [0.2.0] - 2026-11-26

### Breaking

- The `zod` peer range is now `^4.6.7` (was `^4.5.4`). Upgrade zod before installing this release.
- The `convex-helpers` peer range is now `>=0.1.130 <0.2.0` (was `>=0.1.127`). Earlier helper releases do not type-check against zod 4.6.7 without `skipLibCheck`.

### Added

- `argumentFailure` on `createAuthFunctions` and `createAuthReaders` chooses what is thrown when a function's zod argument schema, or the compact pagination filter guard, rejects its input. `'legacy'` (the default) keeps the `ConvexError({ ZodError: [...] })` payload unchanged. `'declared'` throws the built-in `argumentErrors` contract's `INVALID_ARGUMENTS` envelope, which `decodeFailure`, `matchFailure` and `failureOf` read after `combineErrorContracts(appErrors, argumentErrors)`. A function receives `{ source: 'arguments' | 'filter', issues }` and returns the value to throw, for example the app's own `errors.toConvexError(...)`.
- `createEffectFoundation({ argumentFailure })` applies the same policy to Effect command and query `input` validation, including direct and nested `exec`. `'legacy'` keeps the original decoder failure and endpoint projection. `'declared'` throws `INVALID_ARGUMENTS` through Effect API adapters, and a function receives `{ source: 'arguments', issues }` and returns the value to throw. The failure audit emits once per rejection without input or details. `createEffectAuthFunctions` inherits `argumentFailure` for endpoint Zod arguments through its shared auth config.
- `cvx-kit/errors` exports `argumentErrors`, `sanitizeArgumentIssues`, `ARGUMENT_ISSUE_LIMITS` and the `ArgumentIssue`, `ArgumentFailure` and `ArgumentFailurePolicy` types. Issues carry only `path`, `code` and `message`, capped at 20 issues, 32 path segments, 256-character messages and 32 KB in total. cvx-kit never adds the rejected value; messages and path segments are the schema's own, as in the legacy payload.
- `bun run bench:per-call` (`scripts/bench-per-call.mjs`) measures the first call in a fresh process and a warm loop for argument and result parsing, filtered pagination, relation pages, cursor sealing and Effect execution, with database read and policy-call counts. `--source label=root` compares source trees.

### Changed

- `relations.tables.<table>.paginationOpts(...)` still validates its selection at the call, with the same errors in the same order, but builds the `filters` schema only when it is parsed, unwrapped, converted for Convex or emitted as JSON Schema. `pageDto(...)` still reads every selected edge at the call and builds its row validator on first use. Registration, `.pick` and `.extend` build nothing. Exported Convex validators are unchanged. A module that declares many paginated operations no longer pays for the ones a request does not invoke.
- Table materialization compares native validator JSON structurally instead of building canonical strings, and module-scope helper schemas in `cvx-kit/relations` are built on first use.
- Effect command registries no longer read `contract.errors` at registration, so a thunk-declared domain contract is not forced at import.
- Internal boolean checks use zod 4.6 `.validate()` instead of `.safeParse().success`, so a rejected value no longer builds a `ZodError`.
- A paginated call without filters no longer builds the private filter grammar. Relation pages reuse child plans, scope digests and predicate classification across rows within one invocation; read counts, policy calls, error order and cursor bytes are unchanged. Cursor binding data is prepared once per pagination operation.
- The native recipe fast path for pagination DTOs now recognises zod 4.6.7. It was silently disabled on that version.
- Dependencies: convex 1.51.0, convex-helpers 0.1.137, convex-test 0.0.75, effect 4.1.6, zod 4.6.7, `@convex-dev/workflow` 0.5.0, vite-plus 1.8.0, oxlint 1.95.0, oxc-parser 0.160.0, jsdom 31.0.1, React 19.3.1. The `convex`, `effect` and `react` peer ranges are unchanged.

### Notes

- Measured on a frozen copy of a consumer app, importing one API module (local bundle, median of 11 fresh processes, against 0.1.35): 178 → 135 ms and 34.4 → 21.1 MB retained for a payments module, 243 → 184 ms and 39.9 → 34.8 MB for debts, 200 → 162 ms and 35.2 → 26.4 MB for enrollments, 131 → 119 ms and 24.0 → 19.7 MB for contacts. A search module that declares no relation pagination is unchanged (84 → 86 ms, 10.5 MB). First call of a 25-row relation page in the fixture: 29.2 → 25.5 ms; of a 100-row page: 44.5 → 39.6 ms. Other per-call scenarios are within noise. Building a filter schema now happens in the invoked function, so its first call does that work instead of the import.
- With effect 4.1, a handler failure that coincides with a failing finalizer is reported in the combined cause as a defect carrying the same value, where 4.0 reported a failure. cvx-kit's error projection already treats combined causes as unknown failures, so declared failures are classified as before.

## [0.1.35] - 2026-11-25

### Changed

- `namespace` accepts lowercase namespace segments as well as PascalCase ones. Each dot-separated segment is an identifier starting with a letter (`[A-Za-z][A-Za-z0-9]*`), so `namespace('sales', { sales_header, sales_cust_ledger_entry }, { prefixed: true })` works. `qualifiedName('sales_cust_ledger_entry')` gives `'sales.cust_ledger_entry'`, and `microsoft.inventory` strips `microsoft_inventory_`. Prefix matching stays exact and case-sensitive.

## [0.1.34] - 2026-11-25

### Added

- `namespace` recognises tables stored with the namespace prefix: `Inventory_Items` in `namespace('Inventory', …)` has the member name `Items` and the qualified name `Inventory.Items` (typed as literals). Dotted namespaces use underscores, so `Microsoft.Inventory` strips `Microsoft_Inventory_`. Keys without the prefix keep the PascalCase member name. `namespace(name, tables, { prefixed: true })` requires the prefix on every key, as a type error and a runtime error. `namespacePrefix(name)` and `memberName(table, namespace?)` expose the same mapping.

### Fixed

- `namespace` accepts any Convex table name as a key (letters, digits and underscores, such as `Inventory_Items`). It used to reject keys that were not camelCase.

## [0.1.33] - 2026-11-25

### Fixed

- The `reserved-domain-file-anatomy` oxlint rule accepts `namespace(name, { … })` from `cvx-kit/zod-table` as a table topology map in `domain/<module>/table.ts`. The members must all be table definitions, topology maps or table boundaries, so `namespace('X', { foo: 1 })` and a local function named `namespace` are still rejected.
- The `domain-file-responsibilities` oxlint rule allows `namespaceIndex(...)` from `cvx-kit/zod-table` in `domain/table.ts`, next to `createModule`.

## [0.1.32] - 2026-11-25

### Added

- `namespace(name, tables)` in `cvx-kit/zod-table` groups a module map under a declaration-level namespace (`'Inventory'`, or dotted `'Microsoft.Inventory'`). Keys stay the stored table names, so `createModule`, `defineSchema`, ids, queries and generated types are unchanged; namespaced and plain maps mix freely. Members may be `TableDefinition`s or table boundaries, and a boundary under another table's key is a type and runtime error. `namespaceIndex(...namespaces)` returns typed `qualifiedName('items')` (`'Inventory.Items'` as a literal type), `namespaceOf`, `tablesOf` and `has`; `tablesOf(ns)`, `namespaceName(ns)` and `memberName` are standalone. `createModule` and `namespaceIndex` reject duplicate namespace names and tables claimed twice.

## [0.1.31] - 2026-11-24

### Added

- Effect Command and Query executions share a request scope. An `exec` yielded inside another operation's handler or middleware joins its caller's scope automatically, with no flag in the bound context. Audit callbacks, both per-operation and registry-level, receive the scope they entered (`{ root, parent, depth }`, or `undefined` for the outermost operation) as a third argument. An `exec` started through `Effect.runPromise` inside a handler opens a new scope, so yield nested executions instead.

- `createEffectFoundation({ auditFailure })` reports failed Effect commands and queries to a host-free sink: kind, operation, classification, declared error code (or `UNKNOWN_FAILURE`), whether it was declared, the request root and depth. Declared `details` and the decoded `input` appear only through the optional `details` and `input` redactors. Raw input, defect messages and stacks are never included. Each failure is reported once per request, by the innermost operation that failed, so codes from nested registries survive, and a nested failure that a parent recovers from is still reported. `auditFailure.errors` (for example a `combineErrorContracts` result) projects failures that the registry's own contract does not recognize, including those of inline registries. A failed mutation rolls back its writes, so the sink logs, and log streams carry entries to external telemetry. Queries and mutations have no `fetch`. Sink errors never change the original failure. `FailureAuditEntry`, `FailureAuditOptions`, `RequestScope` and `NestedAuditMode` are exported from `cvx-kit/effect`.
- `effectErrors(contract)` in `cvx-kit/effect` returns `fail` and `attempt` bound to a declared error contract. `return yield* fail('NOT_FOUND')` fails with the typed declared error, and `details` may be omitted only for codes that declare no detail fields. `attempt(() => work())` runs sync or async work: a thrown declared error of that contract, or a `ConvexError` carrying one of its declared envelopes (for example from `ctx.runMutation`), lands in the typed failure channel, so `Effect.catchTag('DeclaredError', ...)` recovers it. Any other throw stays a defect. Contracted Command and Query registries whose `errors` is a `defineErrorContract` result also receive `fail` and `attempt` on the operations factory (`operations: ({ command, fail, attempt }) => ...`). Combined contracts cannot create errors and do not get them.
- `foundation.Action({ context, operations: ({ action }) => ... })` runs Convex actions through the same lifecycle as commands: schema-decoded input and result, context injection, default and per-operation guards, middleware, observability, failure audit and request scope. Handlers call queries and mutations through `ctx.runQuery`/`ctx.runMutation` with typed references, and `attempt` turns their declared `ConvexError`s into typed failures. `classification` is optional (default `'action'`), and so is `audit`, per operation or per registry. Audit entries go to the new `writeActionAudit(host, entry)` Foundation option (typically through `ctx.runMutation`); an audited action without that writer fails with `ActionAuditWriterError` before its handler runs. A completed action whose audit write fails still returns its result and reports `ACTION_AUDIT_WRITE_FAILED` to `auditFailure` (or logs a payload-free `action.audit_write_failed` line when no sink is configured), so callers never retry work that already happened. An interrupted audit write still interrupts the action. Actions have no `prepare`, `replayResult`, `permission` or `expose`.
- Domain contracts accept an `actions` section (`defineDomainContract({ errors, actions })`). `foundation.Action({ contract, context, audit?, operations: ({ action, fail, attempt }) => ... })` implements it with exact-key enforcement, `action.<name>(...)`/`action.handler(...)` helpers, an optional registry-level `audit` callback, and getter-declared actions that bind on first execution.

### Changed

- `projectErrorCause` (and therefore the Effect API adapters' `errors` projection) projects a single defect that the contract trusts, such as a declared error thrown with `throw errors.create(...)` inside `Effect.gen`, to its `DeclaredFailure` instead of `UnknownFailure`. Look-alike objects and other defects still project to `UnknownFailure`.
- **Breaking (behavior):** by default (`nestedAudit: 'fold'`), an Effect command nested under an operation that declares an audit callback no longer runs its own audit callback or writes an audit entry. The outermost auditing operation's entry stands for the request. A nested command without an auditing ancestor, such as one inside a query, still audits. Actions never fold, because their `ctx.runMutation` writes commit independently. Set `createEffectFoundation({ nestedAudit: 'separate' })` to keep one audit entry per nested operation.

## [0.1.30] - 2026-11-11

### Added

- `createAuthReaders(config)` in `cvx-kit/auth` returns the query and action constructors (with `include` and `authenticatedUser`) from a config that has no triggers, `wrapDB` or mutation builders. It shares `createAuthFunctions`' implementation and offers no mutation constructors. `AuthFunctionsConfig` is now `AuthReadersConfig` plus the mutation-side fields, so one base config feeds both. Build query modules from readers so their import graph excludes the trigger registry. The Effect auth constructors (`createEffectAuthFunctions`) have no reader variant yet.
- Kit function builders accept `get args()` / `get returns()` and read them only when Convex exports the function's metadata or the function is first called.
- Domain contracts accept getter-declared operations, and getter-declared `input`/`result`/`replayResult`/`wire`. Each is memoized, and registries bind a getter-declared operation on its first execution with the same checks. For Effect registries, `checkArchitecture({ registries })` still binds and validates every operation. Promise-foundation registries cannot be forced, so their getter-declared operations report configuration errors on first execution.
- `scripts/bench-app-load.mjs` (per-request module-load benchmark with a budget check, `bun run bench:app-load`) and `scripts/bench-consumer.mjs` (measures a consumer's Convex entries against a local dist). See `docs/benchmarks/module-load.md`, which also records which entry points reach `effect` (only `cvx-kit/effect`; xstate, evlog and mime are not cvx-kit dependencies, and packaging is unchanged).

### Changed

- Registering a function no longer converts its args or returns to Convex validators or builds its compact filter boundary. The definition handed to Convex exposes them lazily, and the handler builds its parse state on first call. Validation is unchanged. **Timing:** these conversion errors now surface when `exportArgs`/`exportReturns` run (at push, and on every convex-test call) instead of at import: a zod type Convex cannot represent, a conflict between a function's args and its constructor's input args (`Cannot intersect validators with different kinds`), and compact filter-boundary errors. Data-declared non-object zod args and `skipConvexValidation` with custom input args still throw at registration; getter-declared args report them at export or first call. A definition with both non-object zod args and an unconvertible `returns` now reports the args error.
- The first `paginationOpts(...)` call for a selection, and the first plain `pageDto(...)`, use their fresh build instead of capturing and restoring a recipe. A repeated selection captures, and later calls restore. Results are identical across calls.
- The Effect API adapters (`effectApiBuilder`, `effectZodApiBuilder` and the Effect auth constructors) forward accessors instead of spreading the definition, so getter-declared args stay unread.

## [0.1.29] - 2026-11-08

### Added

- `serviceQuery(principal)` and `serviceMutation(principal)` on `createAuthFunctions` and `createEffectAuthFunctions`: internal constructors that run as a host-derived service principal with tenancy and `security.rules` fully applied. Service queries register their secured reader with the query engine in `trusted` scope; service mutations run triggers and then the same secured writer as `authMutation`. Extra fields returned by the principal factory reach `ctx` and `security.rules` (`SecurityBundle<Role>`); an extra named like a native context handle (`db`, `auth`, ...) is rejected. No identity lookup or membership verification runs; `system*` behaviour is unchanged.

### Fixed

- Relation registration no longer rejects Zod's built-in `default`/`prefault` accessors when a bundle contains two Zod copies (esbuild renames the module namespace, e.g. `util_exports2.shallowClone`). Convex module analysis of consumers that resolve `cvx-kit` through a linked checkout failed with `Unsupported stored schema accessor`.

## [0.1.28] - 2026-11-07

### Added

- Support Convex component schemas, table indexes, local infrastructure and mutation builders in the Oxlint plugin. Discover component roots from `defineComponent`, conventional layouts or explicit `componentDirs`.
- Expose `triggerContext(triggers)` to run component-local triggers, including timestamps and tenant ownership, through public and internal custom mutation builders.
- Allow explicit additional domain public files with `domainPublicFiles`, preserving the strict default import surface.
- Recognize component roots, sibling tests and local runtime cycles in architecture checks without exempting neighboring host source.
- Document component authoring across query engines, relations, DTOs, operations, contracts, audit, tenancy, typed host clients and nested tests. Registered-component proofs cover local query authority, timestamp and audit rollback, typed errors and nested workflow dispatch.

### Fixed

- Accept installed workspace package dependencies and builder aliases at component boundaries.
- Clarify component row contracts: native IDs remain supported, while required timestamp results must explicitly validate optional storage fields.

## [0.1.27] - 2026-11-02

### Fixed

- Reduce eager table/contract import cost by constructing strict document and write boundaries directly, sharing private declaration-time field selections while retaining independent public field maps.
- Avoid constructing unused native pagination arguments for relation page results. On audited Zod constructor environments, return the first unselected ordinary page after capturing its isolated private recipe; subsequent calls still materialize independent validators. Variant rows, selected relations, field groups, configured hooks, changed memoizers and unknown peer versions retain reconstruction.

### Added

- An eager consumer benchmark with 87 indexed tables, cross-table document IDs, DTO/command/update/tool composition, native schema maps and 30 distinct domain contracts consumed at import. Compare 0.1.25, 0.1.26 and the candidate in interleaved fresh Node processes, alongside the existing deferred fixture, with full sample distributions and output snapshots. See `docs/benchmarks/module-load.md` for the local results and reproduction steps.

## [0.1.26] - 2026-11-02

### Changed

- Build ordinary and variant table document, insert, update, command, public DTO and tool schemas on first access, retaining stable property identities and independent field maps. Reuse relation page/filter recipes while preserving independent public validators. Scalar pagination continues to observe changes to its mutable source schema on each call.
- Build and validate Effect Query and Command operation registries when their first execution runs. Configuration failures remain cached and surface as execution defects; exposing an operation also validates its registry.

### Added

- `defineDomainContract(() => ({ ... }))` defers contract construction until the first property read, enumeration or other object operation, with the same inferred operation types and literal-key checks as object declarations. Both forms satisfy the domain architecture lint rules.
- `checkArchitecture({ registries: [queries, commands] })` validates deferred Effect registries without executing handlers.
- An import benchmark covering 87 tables, 30 pagination/page contract pairs and 20 Effect registries: `node scripts/bench-relations.mjs . 11 module-load`.

## [0.1.25] - 2026-10-30

### Changed

- Defer each relation table's registration work to its first use: schema helpers, an engine read, or a selected relation that reaches it, including a through relation's junction. `defineRelations` now checks only table names, native table ownership and relation declaration structure, so a registry module costs little to import when a function uses few of its tables. Variant tables still run native table preflight at registration.
- Check each relation edge's field types and supporting indexes on its first read; an edge's targets need only their stored side for that check.
- Compute the registry identity, metadata snapshots and stream schema on demand. Their values are unchanged.
- Bind engine cursors to the registry identity of what their query reads: its table, the relation path to it, and the relations its selection, field groups and relation filters walk, with the tables those relations touch. A page request now materializes only those tables, and a registry change outside that scope no longer invalidates the cursor. Cursors issued by 0.1.24 and earlier still resume: an engine computes the full identity once, on the first such cursor, and continuations are resealed under the scoped binding.
- Build the engine's filter validator per input: relation predicates, and the relation tables they reach, are built only for the relations a filter names. Validation results are unchanged; a page request no longer pays for every relation four levels deep. An invalid edge that the engine filters on now throws when a filter first names it.
- Invalid tables and edges now throw on first use instead of at registration, and later changes to a table's source definitions are ignored only after its first use.

### Added

- `verifyRelations(relations)` runs every deferred registration check now, so a test can fail CI on an invalid registry.
- A registration benchmark: `node scripts/bench-relations.mjs`.

## [0.1.24] - 2026-10-28

### Changed

- Defer eligible private relation DTO reconstruction until projection while keeping registration validation, schema capture and registry identity eager. Public helper schemas remain independent.
- Reduce constructor-dispatch work for ordinary schemas on the audited Zod versions, retaining the original scan for other versions and custom readers. Side-effecting Proxies around Zod internals are unsupported.
- Capture each registered function's top-level argument fields once and reuse its argument object schema; parsing, defaults, refinements and transforms still run on every invocation.

### Added

- Pass the already resolved identity as the second `getAuthUser` argument so consumers can avoid another identity lookup. Existing one-argument callbacks remain supported.

## [0.1.23] - 2026-10-26

### Added

- Opt into compact pagination filter validators with `paginationOpts(selection, { validator: 'compact' })` on tables and relations, retaining precise common generated types and full semantic validation before customization or handlers.
- Export `PaginationFiltersInput` from `cvx-kit/relations` for full-depth filter literals.

### Changed

- Reduce the three-field/13-literal fixture's registered validator by 29.22 times and generated argument declarations by 35.85 times. Native ID-heavy paths retain their validators and can limit compression; default conversion is unchanged.

## [0.1.22] - 2026-10-26

### Added

- Compose domain error contracts with `combineErrorContracts`, preserving the union of declared codes and details.
- Construct validated transport payloads with contract `envelope` and `toConvexError`, and select declared failures with `failureOf` and `isFailure`.
- Opt into original-error React boundaries with `usePaginatedList({ onFailure: 'throw' })`, or inspect the raw `error` alongside the decoded failure.

### Fixed

- Decode one bounded JSON envelope from serialized `ConvexError.data`, using the same strict validation as object payloads.
- Preserve invalid-cursor recovery before list failure throwing, with subscription cleanup and fresh-epoch boundary retry.

## [0.1.21] - 2026-10-25

### Added

- Add typed index ordering, native range bounds, and ordered multi-value traversal for authorized queries.
- Expose page completeness and safe budget continuation, policy-gated field groups, and managed public cursor codecs.
- Export browser-safe filter contracts, typed client failures, React mutation commands, reactive paginated lists, and conservative optimistic list updates.
- Support root native full-text search with authenticated continuation, authorized relation expansion, and React search journals. Search targets and scan limits are admission thresholds; reactive native windows can exceed them.
- Document the new APIs and their authorization, budget, and continuation contracts in the repository-hosted AI skill.

### Changed

- Update development compatibility to Convex 1.48.0 and convex-helpers 0.1.129 while retaining packed consumer coverage for the advertised minimum peers.

## [0.1.20] - 2026-10-18

### Changed

- Reduce repeated schema integrity checks, filter parsing, and DTO construction work during relational queries while preserving existing public APIs.
- Reuse variant field lists and DTO reconstruction factories while validating current row values on every call and returning independent mutable schemas.

### Fixed

- Preserve supported Zod constructor compatibility, live refinement callbacks, native ID validation, and schema mutation isolation across optimized query boundaries.

## [0.1.19] - 2026-10-13

### Added

- Export `createTable` to reuse a shared object of Zod field validators across ordinary table declarations, preserving `zodTable` boundaries, native IDs, field masks, tools, and index inference.
- Reject table-specific declarations that duplicate shared field names, with runtime checks and static rejection for known keys.
- Document reusable table fields in the README and repository-hosted skill.

## [0.1.18] - 2026-10-13

### Added

- Select registered native-ID union members with `forTable` for direct forward and indexed inverse relations, including generated variant-table targets.
- Preserve authorization, bounded pagination, and cursor identity for selected ID members without changing the stored union or root DTO.
- Document native-ID relation wiring, independent link authorization, and additive migration with resumable backfill and rollback.

### Fixed

- Preserve explicit timestamp validators and ordinary boundary masks in `zodVariantTable` when `timestamps: false`, including required server-owned ledger timestamps.
- Reuse equivalent bounded filter grammar and schema nodes so dense relation graphs fit within Convex's module memory limit.

### Compatibility

- Branch-scoped field narrowing and narrowed junction joins are explicitly unsupported in this release; existing branch and junction declarations remain supported.
- Relation declaration changes invalidate prior cursors and require pagination to restart.

## [0.1.17] - 2026-10-13

### Added

- Register generated variant boundaries in relations and the shared authorized query engine, retaining discriminated DTOs and native branded IDs.
- Declare guarded branch references and branch filter allowlists/predicates for direct, nested, and junction relationships.
- Verify installed variant query consumers with sanctioned Convex codegen and native write/read flows.

### Changed

- Run bounded integration tests in CI while retaining the full local unit and relational stress suites.
- Run packed component smoke jobs independently of the main verification job.
- Document complete variant-table registration, authenticated queries, filtering, and continuation in the repository skill.

## [0.1.16] - 2026-10-13

### Added

- Opt-in `zodVariantTable` command, insert, update, public DTO, and tool boundaries with per-variant masks, native storage IDs, and strict discriminators.
- Repository-hosted `cvx-kit` agent skill, installable from GitHub through the skills CLI, with task-specific access to the full documentation.

### Changed

- Keep documentation in `skills/cvx-kit/references` and ship only the README as npm documentation.
- Verify portable skill references in CI and before publication; remove obsolete planning and explainer artifacts.

### Fixed

- Preserve optional/nullable refinements in derived tool inputs and reject bigint command literals before JSON Schema generation.

## [0.1.15] - 2026-10-11

### Added

- Declare a global query engine with only `createQueryEngine({ schema, relations })`.
- Load cursor secrets internally from server environment configuration on first pagination.
- Configure optional engine overrides in a separate second argument, while preserving existing declarations.

### Changed

- Document global engine setup, server cursor secrets, and the purpose of advanced options.
- Publish releases after successful CI for the exact main commit, without repeating tests in the release workflow.

## [0.1.14] - 2026-10-11

### Added

- Typed relational queries with scalar and relationship filters, conditional indexes, global ascending or descending order, and bounded stream pagination.
- Explicit relationship declarations for direct, self, and junction relationships, with paginated child continuations.
- Managed query authorization, shared read budgets, and encrypted cursors bound to the query, principal, tenant, and parent relationship.
- Table DTO options for validated IDs and extensions, including `toPublicDto(row, true)`, plus native-derived `paginationOpts` and page DTO helpers.
- Oxlint enforcement for manual ID projections, copied pagination contracts, and unsafe relational query boundaries.
- Dedicated querying documentation and updated table and rule documentation in `src/docs`.

### Fixed

- Preserve shared validator graphs during native auth registration to avoid repeated validator expansion.

### Verified

- Source, type, rule, and packed-consumer checks; 308 independently audited relational stress sequences across installed and minimum peer versions.
- 33 HTTP responses exercised encrypted cursor pagination and rejection paths on a local Convex backend. Hosted production performance remains unmeasured.

## [0.1.13] - 2026-10-10

### Added

- Implement contracted operations with `command.handler(handler, options?)` and
  `query.handler(handler, options?)` in both Promise and Effect registries.
- Infer each handler's input and result from its operation object key, without
  repeating the operation name; preserve existing named helpers.

### Verified

- Cover contract binding, validation, audits, and handler inference with 684
  runtime tests and strict type fixtures.
- Compile the documentation examples and test packed npm/Bun consumers with
  and without Effect.

## [0.1.12] - 2026-10-10

### Added

- Declare optional domain contracts with root errors, command classification,
  and exact command/query implementation keys in both Effect and Promise registries (#26).
- Share a registry-level command audit default with per-operation overrides,
  preserving replay bypass, schema inference, and transactional rollback.
- Use `createFoundation` for typed Promise registries without installing Effect.
- Enforce reserved domain file declarations through the packaged Oxlint plugin,
  including constructor provenance and declarative contract ownership.
- Document both contract APIs with packed-compiled examples and audit guidance.

### Verified

- Cover native validation, error projection, rollback, audit selection, agent tools,
  workflow integration, and npm/Bun consumers with and without Effect.
- Pass 680 runtime tests, 340 lint-rule tests, and both packed-component CI smoke tests.

## [0.1.11] - 2026-10-09

### Added

- Configure shared post-auth Effect services and command/query handles once across
  all auth, role, admin, and system constructors with `createEffectAuthFunctions` (#24).
- Keep query, mutation, action, and internal system capabilities separately typed
  and configured; preserve secured database wrapping and live action membership.
- Document the shared application factory with packed-compiled examples and
  constructor capability guidance for coding agents.

### Verified

- Cover denied authentication, roles and membership, request-local scopes, context
  collisions, nested command auditing, and registered mutation rollback.
- Preserve packed native auth context compatibility on Convex 1.45 and 1.46.

## [0.1.10] - 2026-10-09

### Fixed

- Preserve native Convex context types in auth, role, admin, and system function
  constructors so secured handlers bind directly to Effect registries (#22).
- Install Standard Schema types explicitly so native contract input and output
  inference works in clean installations.

### Changed

- Update package dependencies and migrate the development toolchain to Vite+ 1.1.
- Require Convex 1.46 or newer and convex-helpers 0.1.127 or newer (below 0.2.0),
  matching workflow 0.4.10.

## [0.1.7] - 2026-10-07

### Added

- Add optional Effect 4 command and query registries with cohesive ordinary,
  Promise, generator, and function handlers, injected services, and scoped API
  execution through native and custom Convex builders.
- Add asynchronous operation contracts, explicit schema adapters, and checked
  transport for declared safe errors.
- Add injectable audited Effect CRUD, host-owned transactional idempotency
  receipts, native durable workflow bindings, and selected domain operation tools.
- Document server-side declaration, composition, API consumption, receipts,
  workflows, and tools with compile-checked public-package examples.

### Fixed

- Preserve native validators, trusted authorization, RLS, triggers, audit, and
  rollback across API, workflow, and tool integrations.
- Reconcile late workflow outcomes without allowing stale generations or late
  completion to overwrite canceled runs.
- Validate retained receipt versions before fingerprints and replay, and require
  current authorization before disclosing replayed results.

## [0.1.6] - 2026-09-19

### Added

- Add five opt-in consumer Oxlint rules for project structure, root wiring,
  application orchestration, internal function ownership, and domain file
  responsibilities. The packaged plugin now includes 20 rules.
- Check colocated test presence, runtime import cycles, and shared-code ownership.
  Export `checkArchitecture` for standalone checks without copying architecture
  test suites into applications. These static checks do not replace behavior tests.

### Fixed

- Resolve tsconfig aliases when checking consumer import boundaries and reject
  migration dependencies from application code.
- Enforce documented ownership of domain implementations, table aggregation,
  query side effects, and component boundaries.

## [0.1.5] - 2026-09-18

### Fixed

- Correct `cvx-kit/oxlint` to enforce the documented consumer `convex/` layout
  rather than this repository's `src/` layout. Keep the six library-authoring
  rules in repository tooling and publish 15 consumer rules, with coverage for
  domain boundaries, auth builders, thin adapters, facade ownership, table
  placement, vocabularies, bounded read syntax, and trigger-owned timestamps.
- Replace consumer `entryPoints`/`packageName` options with `convexDir`; document
  migration, allowed exceptions, and the checks that still need runtime tests.
  Validate the packaged plugin against consumer fixtures installed by npm and Bun.

## [0.1.4] - 2026-09-18

### Added

- Publish the TypeScript Oxlint plugin as `cvx-kit/oxlint`, with six rules for
  component isolation, environment access, schema placement, public facades,
  API ordering, and named private helpers. Consumer entry points and package
  self-import boundaries are configurable.
- Enforce all 15 generic anti-slop rules in the repository and verify the
  published plugin through fresh npm and Bun installations in CI.

### Changed

- Replace cast-heavy command, CRUD, tenancy, auth, webhook, and tool boundaries
  with schema-derived types and validation. Preserve distinct agent-tool result
  types and validate the emitted declarations in packed consumers.
- Tighten TypeScript contracts for query middleware, include transforms, audit
  metadata, and webhook targets. See `docs/upgrading.md` for migration details.
- Format owned source, tests, scripts, and documentation consistently.

## [0.1.3] - 2026-09-06

### Fixed

- Fix Convex ID validation across package boundaries by sharing `convex-helpers`
  as a peer dependency. Export `zid`, `zodToConvex`, and `convexToZod` from
  `cvx-kit/zod-table`; verify differing compatible host versions under npm and Bun (#10).
- Add `Command.withContext<Context, Extension>()` for schema-inferred guards,
  audit callbacks, operation middleware, and correlated registry middleware (#11).
- Add invocation-local `prepare` hooks with authorized, validated replay and
  completion after audit, inside observation. Durable storage remains host-owned (#12).
- Accept concrete and generic `convex-test` backends directly in registration helpers (#13).
- Parse command results once after middleware; handler and middleware result types
  describe schema inputs, while audit, completion, and executor results describe outputs.
- Accept raw command schema inputs at executor call sites while inferring parsed
  outputs for callbacks; reject incompatible typed host contexts and registry middleware.
- See `docs/upgrading.md` for helper peer installation and transformed-result migration.

## [0.1.2] - 2026-08-21

### Added

- `resolveOrganization` hook on `createAuthFunctions`: identity providers
  whose tokens carry no org claims (custom credentials, magic codes,
  memberships in app tables) can resolve organization and role from the
  database. When configured, the hook overrides claim-based resolution and
  fails closed — `null` or an error rejects with `FORBIDDEN`; its `roleSlug`
  still passes `mapRole`, tenancy derives from the hook's organization, and
  `verifyMembership` for actions is unchanged. Hook-less configurations are
  unaffected. ([#8](https://github.com/ImRLopezAG/cvx-kit/issues/8))

## [0.1.1] - 2026-08-17

### Fixed

- Package Convex component schemas exclusively as discoverable `schema.js` and
  `schema.d.ts` files. This restores the approvals tables and the
  `approvalDecisions.by_runId_and_decidedAt` and
  `approvalDecisions.by_runId_and_stepKey_and_actor_actorRef` indexes without
  consumer `patchedDependencies` workarounds or canonicalization conflicts.
- Keep compiled component imports aligned with the discoverable `schema.js`
  filename when runtime functions use the schema directly.
- Include `stepKey` in the public approval callback evidence contract and
  export canonical Zod and Convex callback validators for strict consumers.
- Use component-safe cursor pagination for approval request lists instead of
  Convex's app-only built-in `.paginate()` implementation.

### Added

- Packed-tarball content checks and clean anonymous-deployment smoke tests for
  every bundled component under both Bun and npm installation.
- `components.approvals.health.check`, which verifies the approvals schema
  version and required decision indexes with an actionable failure diagnostic.
- Supported Convex, Zod, Bun, Node.js, and npm versions plus an approvals
  packaging migration note.
- Packed callback and paginated-list smoke coverage through real host wrappers.

## [0.1.0] - 2026-08-14

The big one: the full helper surface, in one release.

### Added

- **Pagination bridge** — `paginated(dto)` boundary schemas
  (`cvx-kit/zod-table`) and an `include(...).paginate(opts, transform?)`
  terminal (`cvx-kit/auth`): cursor pagination bounded by the same maxRows
  policy as `execute`. Under row-level security, pages may be shorter than
  `numItems` (filtered rows); cursors remain correct.
- **CRUD command factory** — `createCrudCommands` (`cvx-kit/crud`):
  create/update/archive operations generated from a zodTable, fully inside
  the audited command pipeline; soft-delete only; `enrich` is required for
  tenantTables (fails fast with `CRUD_ENRICH_REQUIRED`).
- **State-machine helper** — `createStateMachine` (`cvx-kit/state-machine`):
  typed transition legality from constants tuples; `assert` throws
  `INVALID_TRANSITION` via the injected ErrorFactory, dropping straight into
  command guards.
- **Rate-limit middleware** — `rateLimit` (`cvx-kit/middleware`): the first
  packaged middleware, over an injected `@convex-dev/rate-limiter` instance
  (structural typing — zero new kit dependencies). Keyed by `ctx.tenant` by
  default; a missing key is a configuration error
  (`RATE_LIMIT_KEY_MISSING`), never a silent shared bucket.
- **Webhook boundary** — `createWebhookBoundary`, `recordWebhookEvent`,
  `webhookEventsTable` (`cvx-kit/webhooks`): raw-body signature verification
  (fail closed), natural-key dedup transactional inside the target internal
  mutation, host-owned dedup table.
- **Agent tool generator** — `createAgentTools` (`cvx-kit/agent-tools`):
  tool records from the table tool masks, shape-compatible with
  `@convex-dev/agent`'s `createTool` without depending on it; mutation
  handlers route through command executors so agents get audited commands.
- **Typed middleware context** — `Command.middleware<Ctx, Extension>` /
  `Query.middleware<Ctx, Extension>`: `next({ context })` is typed against
  the declared extension; registries and operations accept typed middleware
  without casts (`AnyCommandMiddleware`/`AnyQueryMiddleware` variance seam).
- **Upgrade guide** — `docs/upgrading.md` ships in the package: old way →
  new way per feature for consumers on 0.0.x.

### Changed

- `tools.update` / `tools.id` masks now use `jsonSafeZid` instead of `zid`,
  so ids present as plain strings in generated JSON schemas (compile-time
  `Id<...>` types preserved).
- Release workflow now creates a GitHub Release with this file's section as
  notes, and action pins are updated past the Node 20 deprecation.

## [0.0.8] - 2026-08-14

- Composable next()-based middleware for Command and Query kernels, inside
  pipeline invariants (registry-wide + per-operation, context enrichment,
  result re-parse).

## [0.0.7] - 2026-08-14

- `systemQuery` constructor: internal, include-equipped, RLS-unwrapped.
  BREAKING: `createAuthFunctions` config requires the `internalQuery` builder.

## [0.0.6] - 2026-08-14

- Materialized `convex.config.js` bridges (Convex CLI discovers components by
  that literal filename). BREAKING: mount via
  `cvx-kit/components/<name>/convex.config`; client facades no longer
  default-export the component config.

## [0.0.5] - 2026-08-14

- BREAKING: the Foundation facade is the only runtime surface — kernel
  classes and execution utilities destructure from the instance.

## [0.0.4] - 2026-08-14

- Tarball ships only `dist`, `docs`, and the source test helper
  (`.npmignore`); `cvx-kit/test` registers compiled dist modules.

## [0.0.3] - 2026-08-14

- Opt-in tenancy and security controls: `tenantTable`, `createModule`,
  `security` config on `createAuthFunctions` (role rules + tenant RLS),
  `ctx.tenant`, `cvx-kit/tenancy`, `tenantOwnership` trigger. Command
  guards, permission checks, and the aggregate allowlist.

## [0.0.2] - 2026-08-13

- Shipped package documentation (architecture, conventions, migration,
  llms) at `docs/`; opinionated timestamps on every table; single-path
  component mounts.

## [0.0.1] - 2026-08-13

- Initial release: foundation + approvals components, zod-table boundaries,
  auth constructors, triggers, audited command protocol.
