# Investigation: local table-size latency and bounded residual scans

Investigation and measurement only. Production `src/` was never modified. Benchmark commit
`e522d97` was cherry-picked locally as `4ec9962`; all work stayed in the prepared investigation
worktree. No push, publication, tag, stash, cloud deployment, or application environment-file read.

## Conclusions

1. The table-size cost reproduces without the kit or observer, for `first()`, `take(25)`, explicit
   creation-time index, and explicit ascending/descending order. An independently seeded second
   table reproduces it too. The matching local backend's SQLite implementation eagerly reads and
   decodes the entire requested index interval, ignoring the fetch-size hint. This is a concrete
   local-backend mechanism, not evidence that a 25-document page intrinsically needs all table rows
   in production Convex. No production/cloud backend was measured.
2. The repeated-query-open hypothesis is false for the bounded residual scan. It creates one
   native iterator and delivers 256 documents. Native iterator fetching uses a default 100-row
   prefetch; at rows 101 and 201 another remaining-range fetch is necessary. SQLite eagerly
   materializes that remaining range each time. Native iteration of 256 documents reproduces
   almost the entire kit/manual gap without any kit code. The kit's additional validation,
   authorization, accounting and cursor work is the smaller remainder.
3. The small kit surcharge is mixed: measurable per-request module/engine work plus work that
   increases with document/relation output. Equal native open counts in scenarios 1, 2 and 4 rule
   out extra opens as its explanation. No CPU profile was collected to assign each remaining
   millisecond to authorization, validation, cursor crypto or other subcomponents.

## Evidence in the exact backend revision

Sources retrieved from `get-convex/convex-backend` revision `80befbc`, matching pinned backend
`precompiled-2026-11-16-80befbc`:

- `crates/sqlite/src/lib.rs:128-224`: `_index_scan_inner` executes the requested interval query,
  loops through **every** SQL row, parses its JSON into a document, and returns a collected vector.
  There is no SQL LIMIT or early size-bound on this path.
- Same file, `:576-594`: `index_scan` names its argument `_size_hint` and ignores it, returning a
  stream only after `_index_scan_inner` has materialized that vector. A range covering 1% of the
  table bounds this work; a creation-time range with no bounds covers the entire table.
- `crates/common/src/knobs.rs:637-638`: `DEFAULT_QUERY_PREFETCH` defaults to 100.
- `crates/database/src/query/index_range.rs:274-289`: a refill uses the prefetch hint or that
  default and requests the next bounded-size page from the remaining interval.
- `crates/isolate/src/environment/udf/async_syscall.rs:1869-1876`: iterator next passes no prefetch
  hint; `:2163-2171`: native pagination passes the remaining requested page size instead.
- `crates/indexing/src/database_index_snapshot.rs:566-615`: the persistence consumer stops once
  the requested result count is reached, but that occurs after SQLite eagerly constructed its
  vector. The next refill therefore repeats materialization over the remaining interval.
- By contrast, `crates/postgres/src/lib.rs:1091-1109` honors the size hint as its batch size. This
  is source evidence of a different persistence path, not a cloud performance measurement.

Canonical source URL prefix:
`https://github.com/get-convex/convex-backend/blob/80befbc/`.
Downloaded source evidence is retained under `/tmp/rc4/scan/`.

## Trace through the kit

`src/querying.ts:488` plans the request, bounds native row/byte options against request budgets,
constructs the scope/registry binding, and calls execution. `src/querying/execution.ts:121-165`
constructs a helper stream and wraps it in `EligibleStream`; `leafReader` at `:237-269` tracks
actual leaf iterators. `src/querying/security.ts:488-558` implements a lazy native iterator:
reservation occurs **before** native construction and before each next, settlement records the
actual delivery, and authorization runs for each document. `leafQuery` at `:642-645` supplies the
raw metered leaf; eligibility then authorizes and evaluates residuals in execution at `:389-407`.

At 256 delivered candidates, helper pagination hits the row ceiling. The normal native leaf was
opened once; the split/continuation cursors are encoded from captured completed keys. In this exact case, the helper's 256-row ceiling yields `native-limit` and serializes the keys
it already captured. The fallback `CapturedKey` stream at `execution.ts:307-337` is for an earlier
managed-budget stop: it yields an in-memory entry and delegates metadata, never a database read.
`EligibleStream.paginate` at `:419-471` invokes that encoder only on those managed-budget paths. Sealing does not reopen the query. The legacy engine shows the
same native-open and delivery pattern in these probes.

## Interpreting the fixed surcharge

No-op handlers run in the same A/B query modules, retain their module imports and engine setup,
and perform zero database reads. Their difference establishes a per-request component. Indexed
size-1/10/25 probes establish additional output-dependent cost. Those probes change relation page
sizes too, so they cannot distinguish per-document overhead from per-relation page/cursor work.
The original benchmark's 6-12 ms should not be treated as a universal constant: this investigation
has different call ordering and warm-up history, and the local timings vary.

## Proposed changes, ranked by likely gain

1. **Fix the local SQLite range implementation upstream.** Make bounded fetches stream/limit
   ordered visible documents without eagerly decoding the entire remaining interval. This attacks
   the dominant cost shared by kit and native queries. Expected gain is proportional to replacing
   O(table interval) materialization with bounded work; no patched-backend gain was measured.
   Risk: medium/high. Preserve timestamp visibility, latest-version selection, deletion handling,
   ordering, cursor boundaries and retention validation. Adding LIMIT before latest-version or
   deletion selection is not sufficient proof of correctness.
2. **Use an admitted index for frequent residual predicates where product semantics allow it.**
   The 1% bucket probe demonstrates that narrowing the interval avoids full-table materialization.
   An exact marker index could make this zero-match case empty immediately; that exact new index
   was not measured. Risk: low/medium, with schema/index write/storage cost and planner semantics
   to verify. This does not solve arbitrary residual predicates.
3. **Treat a larger local prefetch as a diagnostic/workaround, not a kit fix.** It reduces repeated
   SQLite materializations while preserving observed per-document authorization/reservation.
   Risk: hidden native prefetch and memory/physical-byte costs increase; delivery accounting is
   not proof of physical I/O limits. No application-wide configuration change is proposed here.
4. **Profile/reduce per-request module/engine setup and relation cursor work after fixing the
   backend artifact.** The no-op delta proves there is request setup to optimize. Cache only
   immutable schema/registry work where contract-safe, never request scopes, policy decisions or
   authorization results across requests. Expected gain: low single-digit milliseconds for the
   request component in these probes; document/relation component is not separately profiled.

There are no two redundant native query opens to remove from the scan. A native-paginate fast path
would be a different design, not a small redundant-open deletion. Any batched leaf adapter must
reserve shared raw/read/byte capacity before consumption, stop without reading an unreserved next
candidate, authorize each document including residual rejects, settle delivered bytes, close native
iterators on success and failure, and produce sealed continuation/split cursors only from completed
safe progress. Preserve fixed-end-cursor behavior and error/atomic-completion semantics. Native
prefetch remains opaque, so replacing the metered iterator with `paginate(256)` cannot be declared
budget-equivalent from these observations alone.

## Reproduction and limits

Commands (from the investigation worktree):

```sh
git cherry-pick e522d97
bun install --ignore-scripts
node scripts/bench-scan.mjs --rows 1000,10000,100000 --runs 15 --output /tmp/rc4/scan/results.json
node scripts/bench-scan.mjs --rows 10000 --runs 15 --prefetch 256 --output /tmp/rc4/scan/prefetch-256.json
node --check scripts/bench-scan.mjs
node --check scripts/bench/scan/measure.mjs
bunx vp lint scripts/bench-scan.mjs scripts/bench/scan/measure.mjs
```

The initial 45-probe run predates runtime syscall counters and the two extra proxied native probes.
Its exact deployed source is in `/tmp/rc4/scan/default-harness/`. The final reproducible harness has
47 probes, syscall counters, explicit prefetch configuration, cross-implementation default-page
assertions, and scoped instrumentation restoration. Production source remains identical throughout.
Two initial fixture schema setup errors were corrected before measurements: native defineTable
cannot accept kit field wrappers, and the kit requires all schema tables in its relation registry.
Those failed setups produced no benchmark samples.

Each timed series has 15 samples after a discarded warm call, with rotating probe order, a changing
nonce except the named cache probe, and nearest-rank percentiles. Client time includes HTTP and
serialization. Native query-form probes return IDs only; A/B/C return the original projected pages.
Their tiny residual differences therefore include different transfer/projection work, and differences
of medians are not exact component timings. Seeding is incremental, excluded, and creates original relation data plus an independent
parent table. The second table has no relations and is only read during probes. The benchmark
observer records successful deliveries and document payload bytes; syscall instrumentation records
API operations, not physical storage fetches. No CPU profile, SQL tracing, cloud benchmark, older
backend comparison, strict fixture TypeScript check, or production acceptance was performed. The
SQL mechanism is supported by matching source and controlled measurements, not a patched-backend
profile. No billable-read or physical-byte claims follow.

## Measurements from the default-prefetch run

p50 milliseconds; 15 samples per cell. The 100k native 25-row page is about 2.56 microseconds per table row.

| Native probe (no observer unless named) | 1k | 10k | 100k |
|---|---:|---:|---:|
| page | 2.84 | 24.76 | 256.07 |
| take | 2.87 | 24.86 | 256.31 |
| first | 2.87 | 24.48 | 255.67 |
| index | 2.79 | 24.70 | 255.53 |
| index-take | 2.81 | 24.69 | 257.25 |
| asc | 2.75 | 24.86 | 255.00 |
| desc | 2.71 | 24.91 | 264.88 |
| iterator | 2.92 | 24.95 | 256.18 |
| bucket | 1.19 | 1.84 | 6.41 |
| construct | 0.74 | 0.88 | 1.06 |
| three | 3.63 | 25.42 | 261.64 |
| take-99 | 3.34 | 25.12 | 256.07 |
| take-100 | 3.32 | 25.48 | 256.03 |
| take-101 | 4.91 | 48.35 | 509.09 |
| take-128 | 5.03 | 48.39 | 509.64 |
| take-256 | 7.40 | 72.18 | 776.38 |
| iterate-99 | 3.38 | 25.14 | 255.26 |
| iterate-100 | 3.26 | 25.08 | 256.70 |
| iterate-101 | 5.01 | 48.32 | 512.38 |
| iterate-128 | 5.25 | 48.72 | 508.71 |
| iterate-256 | 7.57 | 72.44 | 761.83 |
| page/proxy | 3.04 | 25.18 | 255.09 |
| page/untouched | 3.08 | 25.01 | 253.69 |
| index/untouched | 2.70 | 25.01 | 254.49 |
| page/no-nonce | 0.28 | 0.63 | 0.42 |

`three` executes one native 256-row page, then constructs and immediately closes two extra native streams without next calls. These extra starts add little latency: work begins at fetch, not merely builder or stream creation. `construct` does no fetch.

| Scenario / implementation | 1k | 10k | 100k |
|---|---:|---:|---:|
| 1 / A | 6.25 | 28.29 | 259.73 |
| 1 / B | 3.36 | 25.00 | 258.08 |
| 1 / C | 12.00 | 33.27 | 264.93 |
| 2 / A | 14.67 | 37.33 | 268.00 |
| 2 / B | 6.17 | 28.05 | 256.95 |
| 2 / C | 20.67 | 43.19 | 271.61 |
| 4 / A | 7.43 | 12.52 | 16.71 |
| 4 / B | 2.73 | 5.23 | 9.70 |
| 4 / C | 13.62 | 18.80 | 24.05 |
| 5 / A | 12.57 | 76.84 | 772.67 |
| 5 / B | 4.79 | 26.86 | 255.25 |
| 5 / C | 18.89 | 84.11 | 774.87 |

A = rc.4, B = native manual, C = 0.1.35. At 100k, A5 minus native `iterate-256` is 10.84 ms; native `iterate-256` minus B5 is 506.58 ms. This uses differences of medians, not paired CPU self-time.

| 100k reader instrumentation | query builders | outer iterator creations | outer next calls | paginate calls | take calls | gets |
|---|---:|---:|---:|---:|---:|---:|
| A/1 | 1 | 1 | 25 | 0 | 0 | 0 |
| B/1 | 1 | 0 | 0 | 1 | 0 | 0 |
| A/2 | 26 | 26 | 125 | 0 | 0 | 10 |
| B/2 | 26 | 0 | 0 | 1 | 25 | 25 |
| A/4 | 26 | 26 | 125 | 0 | 0 | 1 |
| B/4 | 26 | 0 | 0 | 1 | 25 | 25 |
| A/5 | 1 | 1 | 256 | 0 | 0 | 0 |
| B/5 | 1 | 0 | 0 | 1 | 0 | 0 |

At 1k, scenario 4 has only 10 matching roots: A uses 11 builders/11 outer iterators/51 nexts/1 get; B uses 11 builders/1 paginate/10 takes/10 gets. Other listed scenario counts are size-independent. C has the same outer counts as A. Native `take()` uses internal iterators invisible to the outer reader counter, so the zero in B does not mean zero native streams.

| Setup/output probe | 1k | 10k | 100k |
|---|---:|---:|---:|
| A/noop | 2.38 | 2.48 | 2.44 |
| B/noop | 0.87 | 0.90 | 0.97 |
| A/4/size-1 | 4.33 | 5.23 | 9.53 |
| B/4/size-1 | 1.39 | 1.94 | 6.25 |
| A/4/size-10 | 7.38 | 7.91 | 12.54 |
| B/4/size-10 | 2.91 | 3.00 | 7.35 |
| A/4/size-25 | 7.47 | 11.99 | 16.86 |
| B/4/size-25 | 2.52 | 4.60 | 9.47 |

At 10k, the no-op surcharge is 1.58 ms; indexed relation-page surcharge grows from 3.29 ms at size 1 to 7.39 ms at size 25. At 100k the no-op surcharge is 1.47 ms. This establishes a request component and output-dependent work, without separating each remaining subsystem.

## Causal prefetch experiment and actual native syscall counts

A second clean fixture used the same backend build, data recipe and 10k table size, with only the backend prefetch setting changed to 256. It also enabled runtime syscall instrumentation. Independent fixture/cache history and instrumentation add measurement noise; the sharp boundary change is the causal result.

| Probe at 10k | Default prefetch 100 p50 ms | Prefetch 256 p50 ms |
|---|---:|---:|
| native/page | 24.76 | 26.88 |
| native/iterate-100 | 25.08 | 27.81 |
| native/iterate-101 | 48.32 | 27.71 |
| native/iterate-256 | 72.44 | 28.97 |
| A/5 | 76.84 | 33.78 |
| B/5 | 26.86 | 29.12 |
| C/5 | 84.11 | 40.66 |

The 100→101 cliff disappears, as does the bulk of the kit/manual scan gap. A5 drops 43.06 ms; standalone native iteration drops 43.47 ms. A/B falls from 2.86x to 1.16x. The remaining difference is not repeated range materialization. No production code or kit read policy changed.

| Probe | native queryStream starts | queryPage calls | queryStreamNext calls | queryCleanup calls | native gets | normalizeId calls |
|---|---:|---:|---:|---:|---:|---:|
| A/1 | 1 | 0 | 25 | 1 | 0 | 25 |
| B/1 | 0 | 1 | 0 | 0 | 0 | 0 |
| A/2 | 26 | 0 | 125 | 26 | 10 | 135 |
| B/2 | 25 | 1 | 100 | 25 | 25 | 0 |
| A/4 | 26 | 0 | 125 | 26 | 1 | 126 |
| B/4 | 25 | 1 | 100 | 25 | 25 | 0 |
| A/5 | 1 | 0 | 256 | 1 | 0 | 256 |
| B/5 | 0 | 1 | 0 | 0 | 0 | 0 |
| C/5 | 1 | 0 | 256 | 1 | 0 | 256 |
| native/iterate-256/proxy | 1 | 0 | 256 | 1 | 0 | 0 |
| native/three/proxy | 2 | 1 | 0 | 2 | 0 | 0 |

Counting native stream starts plus native query-page calls gives A/B open totals of 1/1, 26/26, 26/26 and 1/1 for scenarios 1, 2, 4 and 5. The per-request syscall counts were identical across all 15 samples. The scan has exactly one stream, not three. In contrast the synthetic three probe has three native operations but only the one queryPage actually fetches; it takes 29.37 ms.

The 256 normalizeId syscalls on A5, absent in B5, are direct evidence of per-document authorization/table-identity work. A1 has 25 such calls. This does not measure their individual CPU cost.

Verification: default run 135 summaries / 2,025 timed calls; prefetch run 47 summaries / 705 timed calls, all successful. Repeated full results/counts matched warm results. The final prefetch run also passed cross-implementation page equality for default scenarios 1, 2, 4 and 5. Both runners completed owned-process cleanup assertions and removed their fixtures. An independent check rebound both default-run ports; the prefetch-run cloud port was also rebound. Syntax and lint checks passed. Production `src/` diff is empty. No production fix, older-backend/cloud measurement, or patched-SQLite validation is claimed.
