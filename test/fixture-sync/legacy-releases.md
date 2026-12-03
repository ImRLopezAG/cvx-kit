# Historical release inputs

`scripts/legacy-release.mjs` downloads exact npm tarballs and verifies their
checked-in SHA-512 integrity pins before extraction, including on cache hits.
Only verified tarballs are cached under the OS temporary directory; each use
extracts into a fresh temporary directory and removes it after the proof.
No Git history or full-depth checkout is required.

- `cvx-kit@2.0.0-rc.21` (release source commit `3812793d`): the browser upgrade
  and SQL compatibility proofs use its actual compiled adapters, delivery
  queue, sync kit and React bindings. The registry-recovery harness is current,
  with all library imports redirected to the published old implementation.
- `cvx-kit@0.1.35` (release source commit `8d979a5`): request benchmark parity
  tests restore original sources from the verified package's source maps to
  preserve source-level bundle attribution. They run in shallow clones too.

The manual historical profiling/benchmark tools (`bench/v1-source.mjs`,
`bench-perdoc.mjs`, `profile-perdoc.mjs`) still accept or select Git revisions.
These are opt-in research tools, not test or CI prerequisites. Their revision
availability must not control which tests run.
