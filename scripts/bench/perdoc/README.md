# Per-request and per-document relation cost

Run `node scripts/bench-perdoc.mjs --rows 1000,10000 --runs 50 --output /tmp/rc5/final.json`.
Repeat the same command with a second output path. A is this source tree, D is the immutable
`e0d394a` source extracted with `git archive`, and B is hand-written Convex. All execute in
one isolated, seeded local backend with the pinned client/backend used by `bench-scan.mjs`.
No application environment files or cloud deployment are used. The runner owns and cleans its
process groups and temporary fixture.

The indexed scenario returns root pages of 1, 10 and 25 with one owner and one child page.
Child page size matches root page size in all implementations. At 1k rows the 1% index has
only ten matching roots, so a size-25 request returns ten roots. Scenario 5 reads at most
256 raw candidates and returns an incomplete zero-match page. SQLite range materialization
makes that scan dominated by local storage behavior; see `../scan/REPORT.md`.

Each probe gets a discarded warm call. Timed calls run serially in rotating implementation
order with changing nonces. Each response must match its warm response, including syscall
counts. Before timing, the selected pages must match across implementations. The complete
A and D responses must also match at each page size after replacing cursor strings
with a fixed marker. rc.5 deliberately changes token bytes and finished child cursors. Child metadata is stripped only for the timed transfers to native B. Counters observe
native API document deliveries and payload bytes, not physical backend I/O.

`--experiments all` adds two diagnostic-only source copies inside the fixture:

- E returns raw strings from `seal`, to isolate sealing cost. It deliberately removes cursor
  security and must never be used as production code. Opening remains unchanged.
- F records native iterator document/table/ID provenance in a request-local WeakMap and skips
  normalizeId only when the document object and unchanged ID match that provenance. It is a
  hypothesis test, not an approved optimization or a promise about arbitrary custom readers.

The fixture instruments codec seal/open and common-binding preparation counts without reading the frozen backend clock.
Both normal and diagnostic runs also probe Web Crypto in query and mutation functions,
invalidate a query dependency between identical-argument calls, and time repeated primitive
sealing operations with a 200-byte plaintext and 300-byte AAD. The native experiments use
HMAC(AAD || plaintext) as a synthetic IV before AES encryption. They are speed probes only,
with fixed inputs and no production token format, authentication protocol or key lifecycle.
Do not adopt them as a cryptographic construction based on these measurements.

For Node CPU attribution, run `node scripts/profile-perdoc.mjs /tmp/rc5/relations.cpuprofile
4032011`. It bundles the profile fixture, seeds and warms convex-test, then samples 500
indexed 25-root relation requests at a 100-microsecond interval. The output bundle and source
map remain alongside the profile. convex-test itself scans and compares in-memory documents;
its self time is not kit CPU or a measure of real Convex syscall cost.
