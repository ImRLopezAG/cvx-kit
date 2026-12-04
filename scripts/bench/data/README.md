# Data-scale benchmark

Run from the repository after `bun install --ignore-scripts`:

```sh
node scripts/bench-data.mjs
node scripts/bench-data.mjs --rows 1000,10000,100000 --runs 50 --output /tmp/rc4/data-bench-results.json
```

The runner copies this tree into a disposable fixture, starts an anonymous local
Convex 1.51.0 backend, and removes the fixture and owned process groups on exit.
Its temporary HOME prevents reuse of logged-in or anonymous deployments.
The backend is pinned to `precompiled-2026-11-16-80befbc`; cached executables
are copied into the temporary home. CLI version/AI-file update checks are disabled.
No package is published or cloud deployment selected. Initial backend download
requires internet access. Source changes in this checkout are included.

Each parent has one of ten shared owners, three direct children, and two junction
edges to shared tags. Parent payloads include 96 text padding characters; children
include 64. Indexes cover bucket (1% selectivity), child parent, and edge parent.
Rows are seeded in batches of 100, incrementally up to each requested size,
with a 100 ms pause between batches to respect the local backend write-rate limit.
Seed time is excluded; the largest default dataset contains 600,020 documents.

A runs the current source relation engine. B uses native pagination plus parallel
manual lookups, without memoizing shared targets. C runs the 0.1.35 source from
commit 8d979a5 via `v1-source.mjs` by default (`CVX_BENCH_V1_REF` overrides it);
if that revision is absent, the runner records
the reason and skips C. All implementations use the same stored documents. Each has a separate query
module; the manual module imports no kit schema or engine.

Scenarios are plain list, one + many, one + many + through, indexed 1% filter
with one + many, deliberately unindexed zero-match filter with a 256-candidate
budget, and page 21 of one + many. Each page has at most 25 parents. For the
zero-match case B paginates 256 candidates then applies the predicate in JS;
this matches the engine's bounded residual scan, including its empty result.
This case intentionally measures budget exhaustion, not a complete table scan.

Before timing, one discarded call warms each implementation and asserts complete
selected-document equality. Relation cursor metadata is removed on the server
before returning the same selected-document shape for every implementation. All 20 cursor
setup pages are also compared. Each timed response is checked against the warm
result. Timed calls run serially in rotating A/B/C order. A changing unused nonce
argument forces a distinct Convex query-cache key on every request. Latency
includes HTTP transport, backend execution and response decoding, and excludes
result assertions. p50/p99 use nearest rank; with 50 runs p99 is the maximum.
Deep-page timing measures only the final page; cursor acquisition is excluded.

Counts observe actual native API document deliveries: iterator results, gets,
and rows returned by paginate/take. Bytes sum Convex `getDocumentSize` on those
documents, counting repeat gets. This is application payload accounting, not
Convex storage/index/prefetch I/O or billable bandwidth. Server filtered-out rows
would be invisible, so B's residual predicate runs after native pagination.
Iterator end probes appear in `next` but are not documents. All three paths use
the same instrumentation. JSON retains every sample, read counters, versions,
and source HEAD. It contains no admin keys.

This is a five-table data-scale fixture. It does not measure 40–50-table registry
startup, concurrency, production/cloud network latency, authorization policy
cost, large fanout, write contention, or native backend storage I/O. The test
fixture deliberately allows local unauthenticated calls and must never deploy
to a shared or cloud backend.
