# Local range-scan investigation

Run from the repository root after `bun install --ignore-scripts`:

```sh
node scripts/bench-scan.mjs --rows 1000,10000,100000 --runs 15 --output /tmp/rc4/scan/results.json
node scripts/bench-scan.mjs --rows 10000 --runs 15 --prefetch 256 --output /tmp/rc4/scan/prefetch-256.json
```

This investigation harness copies the production sources into a disposable local Convex fixture.
It never changes production sources or selects an application deployment. It retains the original
benchmark's process ownership, isolated home, local backend pin, and cleanup assertions.
Do not use this fixture for application data or expose its anonymous local backend.

The fixture adds an independently seeded second parent table, native query-form probes,
99/100/101/128/256-row iterator probes, reader counters, and runtime syscall counters.
`DEFAULT_QUERY_PREFETCH` changes only the disposable backend's iterator fetch size.
This is a diagnostic backend setting, not a recommendation for a kit default.

Timed calls rotate probe order and use a unique nonce, except the named no-nonce cache probe.
All repeated results must equal their warm response. The final harness also compares the default
scenario 1/2/4/5 pages across kit, manual, and legacy implementations. API counters observe deliveries,
not physical storage reads. Native `take` constructs iterators internally; syscall counters see those
starts even though the outer reader's iterator counter does not.

The module no-op probes retain module import and engine initialization but do no reads. Indexed
page-size probes change both root and selected relation page sizes, so their slopes cannot isolate
per-document work from relation-page/cursor work. Their output sizes differ intentionally.

The initial default-prefetch run preceded the syscall instrumentation and two additional proxied
native probes. Its exact deployed fixture is retained in `/tmp/rc4/scan/default-harness/`; the final
harness adds those diagnostics without changing production source. All raw run artifacts live under
`/tmp/rc4/scan/`. The investigation report is `REPORT.md`, also delivered at
`/tmp/rc4/scan-report.md` with the final worktree and commit receipt.

These are serial local SQLite measurements. They do not establish cloud latency, billing, physical
I/O, concurrent performance, or behavior of arbitrary authorization policies.
