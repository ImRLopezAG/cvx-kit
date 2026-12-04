# cvx-kit

[![CI](https://github.com/ImRLopezAG/cvx-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/ImRLopezAG/cvx-kit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/cvx-kit)](https://www.npmjs.com/package/cvx-kit)

Reusable Convex application kit: `k` validators built on native Convex
validators, table boundaries, foundation kernels, a generic approvals
component, auth-aware function constructors with per-app role vocabularies, an
application trigger registry, and an audited command protocol.

```sh
bun add cvx-kit@^2
# or: npm install cvx-kit@^2
```

The stable 2.x release line starts at 2.0.1; 2.0.0 is skipped. These commands select the latest compatible stable 2.x release.

Supported versions: Convex `^1.46.0`, convex-helpers `>=0.1.130 <0.2.0`, Bun
`1.3+`, and Node.js `>=24.0.0` with npm `11+`. The library runtime is ESM-only.
Zod is not required. Install `zod` (`^4.6.7`) only to use the optional
`cvx-kit/zod` interop entry; install `effect` (`>=4.0.1 <5`) for
`cvx-kit/effect`.

To upgrade from cvx-kit 0.1.x (Zod), follow the
[2.0 migration guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/migration-v2.md).

## Toolchain

- `bun install` — dependencies
- `bun run test` — vite-plus test suite (`vp test run`, convex-test on edge-runtime)
- `bun run typecheck` — `tsc --noEmit`
- `bun run build` — `vp pack` (tsdown on Rolldown); all build options live in
  the `pack` key of `vite.config.ts`: per-module ESM + `.d.mts` to `dist/`,
  target ES2025, minified, deps external, publint-verified
- `bun run build:codegen` — re-run `convex codegen` for both components, then build

## Documentation

Full docs live on [GitHub](https://github.com/ImRLopezAG/cvx-kit/tree/main/skills/cvx-kit/references)
and are bundled with the repository's [agent skill](https://github.com/ImRLopezAG/cvx-kit/tree/main/skills/cvx-kit).
The npm package includes this README and the Markdown references. Install the
full agent skill separately.

If you use a coding agent, install the cvx-kit skill from your application directory:

```sh
npx skills add ImRLopezAG/cvx-kit --skill cvx-kit
```

The [skills CLI](https://www.skills.sh/docs) lets you choose your agent. Installation
is project-scoped by default; add `--global` only for a user-wide install. Public
GitHub installation needs no login. Preview available skills with
`npx skills add ImRLopezAG/cvx-kit --list`.
The skill reads the guides needed for each task instead of loading all docs.
Check your installed package version against the skill's source revision before
using newer APIs. For a release containing the skill, use its GitHub tag URL
(`https://github.com/ImRLopezAG/cvx-kit/tree/<tag>/skills/cvx-kit`) as the install source.

Maintainers edit `skills/cvx-kit/references/` directly. CI verifies that relative
links remain inside the installed skill with `bun run skills:check`.

Guides:

- [`native-id-relations.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/native-id-relations.md) — native-ID union links, authorized inverse pages, and migration

- [`architecture.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/architecture.md) — the layered application shape the kit encodes
- [`conventions.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/conventions.md) — the doctrine: folder structure, file anatomy, naming grammar, import rules
- [`k.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/k.md) — the `k` validators: factories, chains, parse and issues, dates, JSON Schema, Zod interop
- [`table.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/table.md) — one field object per entity, masked into every boundary
- [`migration-v2.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/migration-v2.md) — moving an app from cvx-kit 0.1.x (Zod) to 2.0
- [`auth.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/auth.md) — auth-aware function constructors from injected policy
- [`commands.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/commands.md) — Effect command declarations, lifecycle, and migration
- [`effect.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/effect.md) — opt-in Effect v4 registries, injected services, and shared API builders
- [`domain-operations.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/domain-operations.md) — server domain/API examples, contracts, errors, receipts, workflow steps, and selected tools
- [`triggers.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/triggers.md) — trigger registry, timestamps/append-only/no-delete
- [`approvals.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/approvals.md) — declarative approval workflows
- [`tenancy.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/tenancy.md) — row-level security (roles) with opt-in multi-tenant isolation
- [`crud.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/crud.md) — the CRUD command factory
- [`webhooks.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/webhooks.md) — the sanctioned webhook boundary
- [`agent-tools.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/agent-tools.md) — agent tools that are audited commands
- [`upgrading.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/upgrading.md) — upgrades within 0.1.x, old way → new way
- [`maintainability.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/maintainability.md) — keeping a Convex app maintainable long-term
- [`migration.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/migration.md) — restructuring an existing raw Convex project into this architecture
- [`llms.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/llms.md) — optional condensed reference for coding agents

## Local collections and queued writes

`cvx-kit/sync` is a supported module for local collections, saved rows and
durable queued writes with Convex. Use `KitScope` from `cvx-kit/react` to bind
collections to the authenticated viewer. Chrome is the priority browser.
Sync uses the optional `@tanstack/db ^1.0.0-rc.1.5` peer; upstream has not
published a stable 1.x release.
Read the [sync guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/sync.md)
for scope isolation, refusal recovery, storage adapters and write guarantees.
See [Sync stability](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/sync.md#stability) for the 2.x promise and tested compatibility limits.

## Tree-shaking

Production ESM bundlers can discard unused named exports. Server entries such as `cvx-kit`, `cvx-kit/auth`, `cvx-kit/table`, `cvx-kit/triggers`, and `cvx-kit/sync/server` do not import the React or sync client. Use `cvx-kit/react` and `cvx-kit/sync` in clients; the sync engine loads dynamically when needed. Platform adapters belong to their named runtime (`sync/node`, `sync/browser`, or `sync/expo`).

The `k` namespace keeps its validator factories together. Importing `cvx-kit/zod` (also reached through `cvx-kit/zod/classic`) installs schema prototype methods, and importing `cvx-kit/json-schema` registers JSON Schema conversion; these imports intentionally have side effects. Tree-shaking removes unused code from a bundle; it does not defer native ESM module evaluation.

Use `cvx-kit/zod/core` for conversion functions or `kZodIds` without installing `.toZod()`, or `cvx-kit/zod/classic/core` for pure classic conversion. Registry-only imports discard the converter. To install the Mini method explicitly, call `installZod()` from `cvx-kit/zod/install`; importing that function alone does not install it. All paths share the same registry. Existing `cvx-kit/zod` and `cvx-kit/zod/classic` imports keep their install-on-import behavior.

Release checks run `bun run check:tree-shaking` against built entries and `bun run test:package:tree-shaking` against the packed artifact, using both esbuild and Rollup. Per-export byte budgets and module exclusions live in `scripts/tree-shaking-budgets.json` and `scripts/check-tree-shaking.mjs`; budget changes require measured evidence.

## Per-request import cost

Convex evaluates a function's whole static import graph on every request, and queries and mutations cannot use dynamic `import()`. Whatever a module builds at import is paid on every call. The kit builders do not convert validators at registration. Convex reads them when it exports function metadata at push, and the handler builds its parse state on first call. To keep a module from building schemas for functions it is not serving, declare them lazily:

```ts
export const listPayments = authQuery({
	get args() {
		return financeContract.queries.listPayments.input
	},
	get returns() {
		return financeContract.queries.listPayments.result
	},
	handler: (ctx, args) => ctx.queries.finance.exec('listPayments', args),
})
```

With `args: contract.queries.x.input`, the property read builds the schema at import. A getter defers it, which makes the getter form the recommended one: on the benchmark app (about 30 tables, 14 functions) module load drops from 8.43 ms to 6.30 ms. The property form stays supported, and the v2 codemod writes getters unless given `--no-getters`. Declare contract operations as getters too (see the [domain contracts guide](./skills/cvx-kit/references/domain-contracts.md)), so that reading or executing one operation builds and binds only that operation. Keep the trigger registry out of query modules with `createAuthReaders` (see `cvx-kit/auth` below). Validation is identical in every form.

Two more things keep the deferral intact. First, a `paginationOpts(...)` or `pageDto(...)` call at module scope outside a contract still builds at import, so put it behind a getter or inside the operation that uses it. Second, pass Convex's generated builders (`query`, `mutation`, ...) to the kit constructors. A wrapper that spreads or copies the definition reads its getters at registration.

## Modules

### `cvx-kit/k`

Schemas are written with `k`. Each `k` schema carries a plain native Convex
validator, which is what Convex receives for args, returns and tables. The kit
runs checks, defaults, normalisers, refinements and transforms only where a
schema declares them; a function with none does no validation work of its own.

```ts
import { k } from 'cvx-kit/k'

const renameArgs = k.object({
	id: k.id('documents'),
	title: k.string().trim().min(1).max(200),
})
type RenameArgs = k.input<typeof renameArgs>
```

Application `parse`/`safeParse` strips unknown object keys by default. Add
`.strict()` or use `k.strictObject` to reject them; `.loose()` keeps them.
Function args and returns, table writes and other kit boundaries stay strict.
`k.int()` and `.int()` accept only safe integers; `.safe()` is redundant on an
integer. `k.number()` accepts NaN and infinities unless `.finite()` is added.

Failed declared checks throw a `ConvexError` with data
`{ code: 'VALIDATION', issues: [{ path, code, message }] }`. `k` schemas
implement Standard Schema v1; `toJsonSchema` (`cvx-kit/json-schema`) and
`toZod` (`cvx-kit/zod`) convert them for agent tools and Zod-only libraries.
`toZod` carries refinements, checks and transforms, and `toZod(schema, { zod: z })`
returns classic Zod built with the app's `import * as z from 'zod'`.
See the [`k` guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/k.md).

### `cvx-kit/table`

One field object per entity, masked into every boundary it crosses:

```ts
import { k } from 'cvx-kit/k'
import { kTable } from 'cvx-kit/table'

export const documents = kTable(
	'documents',
	{
		title: k.string(),
		ownerId: k.id('users'),
		secretNote: k.string(),
	},
	{
		commandFields: ['title'], // what a command may say
		publicFields: ['title', 'ownerId'], // the DTO allowlist
	},
)
// documents.table → defineTable(...) for schema.ts
// documents.toPublicDto(row) → projects AND re-checks (runtime redaction)
```

For fields shared across tables, create a reusable declaration function:

```ts
import { createTable } from 'cvx-kit/table'

const customTable = createTable({ ref: k.string(), nextActivity: k.string() })
const tasks = customTable('tasks', { title: k.string() })
const projects = customTable('projects', { name: k.string() })
```

It accepts the same arguments and returns the same boundary as `kTable`.
Table-specific fields cannot repeat shared field names. See the
[`table` guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/table.md)
for field masks and examples.

Every table gets `createdAt`, `updatedAt`, and `archivedAt` baked in —
opinionated, server-owned, always excluded from inserts and commands
(expose them via `publicFields` when a DTO needs them). Register the
`timestamps` trigger once and they maintain themselves; `archivedAt` stays
under application control.

`kVariantTable` covers discriminated-union tables. Tool masks keep `k.id(...)`;
`toJsonSchema` renders ids as strings while the `Id<...>` type is preserved.

### `cvx-kit/relations` and `cvx-kit/querying`

See the [querying guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/querying.md),
[DTO parameters](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/table.md#public-dto-parameters), and
[consumer rule reference](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/oxlint.md#dto-and-pagination-diagnostics).

Declare relationships once in `convex/relations.ts`, then configure the engine
once in `convex/querying.ts`. Both factories are also available from the package
root. The relations subpath exposes declarations and public types; executor
metadata and managed reader capabilities are internal.

```ts
// convex/relations.ts
import { defineRelations } from 'cvx-kit/relations'
import './domain/tasks/table' // Establish native indexes before compiling the registry.
import { tasks, labels, edges } from './domain/tasks/schema'

export const relations = defineRelations({ tasks, labels, edges }, (r) => ({
	tasks: {
		referenceTask: r.one.tasks({ from: r.tasks.reference, to: r.tasks._id }),
		labels: r.many.labels({
			from: r.tasks._id.through(r.edges.task),
			to: r.labels._id.through(r.edges.label),
		}),
	},
}))
```

The tables can be `kTable`, `createTable`, `tenantTable`, or three-argument `kVariantTable` boundaries, with
indexes supporting each declared lookup. Names can distinguish multiple edges
to the same table; references can point to the same table. A one edge returns a
public DTO or `null`. A many edge returns a bounded native page. Junction output
preserves duplicate edge occurrences, even when target reads are memoized.
Missing and unreadable targets have the same public result.

`defineRelations` checks table names, native table ownership and the structure
of relation declarations. Variant tables also run their native table preflight
then, to expose common-field references. It captures each table's stored field semantics,
public DTO validation, variants and active indexes on that table's first use:
its schema helpers, an engine read, or a selected relation that reaches it. Each
edge's field types and indexes are checked when the edge is first read. Invalid
tables and edges throw on first use instead of at registration. Complete schema
and index configuration before calling `defineRelations`. Later changes to
source declarations do not affect a table after its first use. Create a new
registry to adopt changes. Caller-owned declarations remain mutable.

`defineRelations` itself runs nothing: its callback and checks run on the
registry's first use. Call `verifyRelations(relations)` in the schema module so
a push fails on an invalid registry whatever the module load order:

```ts
// convex/schema.ts
import { verifyRelations } from 'cvx-kit/relations'
import { relations } from './relations'

verifyRelations(relations)
```

Relation DTOs only validate; they never transform stored values. Refinement
closures still observe application state.

Variant tables keep their discriminated public unions. Use the relation callback's
second argument, `branch('payments', 'creditor_payment').creditorId`, for a
branch-specific reference; its tag is checked before lookup. See the
[variant querying guide](skills/cvx-kit/references/variant-querying.md) for the
complete authenticated flow and branch filter syntax.

```ts
// convex/querying.ts
import { createQueryEngine } from 'cvx-kit/querying'
import schema from './schema'
import { relations } from './relations'

export const querying = createQueryEngine({ schema, relations })
```

One engine serves every registered table. Cursor keys load internally on first
pagination from `CVX_QUERY_CURSOR_SECRET`, a random 64-character hexadecimal secret
(32 bytes). For rotation, set `CVX_QUERY_CURSOR_KEYS_JSON` (key IDs mapped to
64- or 128-character hex secrets; a former single secret goes under `default`) and `CVX_QUERY_CURSOR_CURRENT_KEY_ID`; this pair takes precedence, so delete both when you switch to the single secret (the kit logs a warning when both forms are set).
Keep key material out of arguments, client code, and logs. Optional overrides
belong in a separate second argument; see [querying](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/querying.md). The default codec
uses native Web Crypto HMAC-SHA-256 and AES-256-CTR with a synthetic IV,
without a plaintext fallback; identical
payloads under the same binding reveal equality. Tokens bind filters, selected
output, index, order, relation ancestry, principal/tenant/security scope, and
registry/policy/engine versions. Page-size changes alone remain valid. Retain
old keys during rotation when existing cursors should continue working.
The current token format rejects older tokens. Finished child pages return an empty
`continueCursor`; sending it back fails before row reads. Root cursors stay sealed.

Private DTO schemas are built on a table's first projection, and helper schemas
are memoised. See [registry capture](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/querying.md#registry-capture-and-private-dtos).

Use the registry's validators in domain contracts and an authenticated Query
registry handler:

```ts
const options = relations.tables.tasks.paginationOpts({
	department: true,
	status: true,
	labels: { name: true },
})
const result = relations.tables.tasks.pageDto({ labels: true })

// In the Query operation's handler, ctx comes from createAuthFunctions.authQuery.
const page = await querying(ctx)
	.tasks.where({ tenant: ctx.tenant })
	.with({ labels: true })
	.paginate(args)

// A separate authenticated child endpoint validates parent with tasks.schema.shape._id.
const nextLabels = await querying(ctx)
	.tasks.relation(parent, 'labels')
	.paginate({ numItems: 25, cursor: page.page[0].labels.continueCursor })
```

Select filterable stored fields explicitly, including server-owned fields when
needed. Public DTO fields do not determine filter eligibility. Scalar predicates
support equality, ranges, `and`, `or`, and `not`; many predicates use `some` or
`none`. Eligibility and composed read authorization run before parents fill a
page. Parent, junction, target, and continuation reads all recheck authorization.
`include` and `paginated(dto)` retain their existing behavior independently.

For large generated static APIs, opt into compact argument validators with
`paginationOpts(selection, { validator: 'compact' })` on a table or relation.
Use the resulting schema with cvx-kit's authenticated builders. Common filters
remain precisely typed; deeper generated filter branches become opaque where
native ID checks allow it. Full depth, node, membership, and value validation
still runs before customization or handler work. Use `PaginationFiltersInput`
from `cvx-kit/relations` to check deeper filter literals. See the
[compact filter guide](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/querying.md#compact-generated-filter-validators)
for registration requirements and ID-heavy size limits.

Chain `.when(value, 'index_name')` to choose the first present condition: `false`,
`0`, and `''` are present; `null` and `undefined` are absent. The gate does not
bind an index field; validated filters and server `.where(...)` constraints do.
An incompatible explicit choice fails. Automatic selection uses the longest
usable equality prefix, then stable index-name order, with creation-time fallback.
`order: 'desc'` reverses the chosen native index order. Native continuation,
split/end cursors, and page status are preserved, with external tokens protected.

Browse page sizes are positive integers up to 100; central `maxPageSize` may lower that
ceiling. Central budgets bound read operations, index ranges, raw candidates,
observed/reserved document bytes, fan-out, depth, and memo entries across a
request, including policy reads. Native request read limits may lower ceilings.
An incomplete eligibility proof throws `MANAGED_READ_BUDGET`; it is never an
empty exhausted page or a negative predicate. Output relationship depth is at
most four. Traversal executes in the caller's query transaction and may require
many reads. Application/helper accounting does not measure physical platform I/O.

Kit auth query contexts carry the engine's private read capability. Unknown
contexts fail closed unless a centrally configured trusted adapter attests their
query reader, effective policy, and security scope. Mutation/action contexts,
vector search, arbitrary predicates/projections,
and custom sorts are outside this API.

Root full-text search uses a declared native search index and keeps native relevance order:

```ts
const page = await querying(ctx)
	.tasks.search('search_text', input.text)
	.where({ status: 'open' })
	.include({ finance: 'if-permitted' })
	.with({ labels: true })
	.paginate({ numItems: 25, cursor: input.cursor, scanLimit: 250 })
```

Declare `search_text` on the exact native table registered in `relations`.
Search supports the existing root filters, field groups and nested output;
direct `.relation(...).search(...)` is unsupported. Nested relationship pages
remain ordinary browse pages. Root search returns `paginationMode: 'native-search'`,
null split metadata, and no caller-pinned `endCursor`, custom order or refill.
A short or denied-empty page can still have `isDone: false`: continue manually
with its `continueCursor` (or `usePaginatedList().fetchNextPage()`).

Search `numItems` requests a positive integer initial native target, clamped by
central limits and the remaining branch threshold. Live windows can return more raw rows.
`scanLimit` is a cursor-branch admission threshold: all raw candidates, including
denied rows, count in authenticated `seen` state. A whole window can overshoot
(e.g. seen 6 + 5 rows with limit 9 returns all authorized rows, then stops with
`result-cap`). Replaying a cursor repeats that branch; this is no global quota.
Root search payload accounting is separate from shared policy/relationship read,
byte, depth and fan-out budgets. Any unfinished nested read, policy exception or
DTO failure aborts the whole page and mints no new continuation.

Project errors explicitly at registered endpoint boundaries: ordinary `authQuery`
handlers catch and throw `new ConvexError(queryFailureContract.project(error))`
from `cvx-kit/querying`. Effect constructors configure
`query: { errors: queryFailureContract }` and wrap the promise in
`Effect.tryPromise({ try: () => /* search page */, catch: error => error })`.
The declared contract sanitizes unknown failures; do not transport raw exceptions.
See the [search contract](skills/cvx-kit/references/querying.md#root-full-text-search)
and [React list protocol](skills/cvx-kit/references/client-list.md).

Argument and compact-filter validation failures throw `KValidationError`
(`ConvexError({ code: 'VALIDATION', issues })`) by default. Pass `argumentFailure: 'declared'`
to `createAuthFunctions` / `createAuthReaders` to throw the built-in
`argumentErrors` `INVALID_ARGUMENTS` envelope instead (bounded `{ path, code, message }`
issues, never the input), or a function returning the value to throw. Decode it
with `combineErrorContracts(appErrors, argumentErrors)` from `cvx-kit/errors`; see
[client failures](skills/cvx-kit/references/client-failures.md#argument-validation-failures).

Set `argumentFailure` on `createEffectFoundation` for Effect command and query
`input` validation, including direct `exec` calls. The default preserves the
decoder failure (`UnknownFailure` at endpoints with declared error projection).
Opt in to `'declared'` or supply a hook that receives
`{ source: 'arguments', issues }` and returns the value to throw.

For manual projection, `tasks.toPublicDto(row)` still omits IDs and unselected
storage fields. `tasks.toPublicDto(row, true)` or `{ _id: true }` adds the branded
ID only. Computed extensions use matching schemas:

```ts
const extend = { url: k.string() }
const dto = tasks.toPublicDto(row, {
	_id: true,
	extend,
	values: { url: `https://example.test/tasks/${row._id}` },
})
const returnSchema = tasks.dto({ _id: true, extend })
```

To migrate, replace manual ID spreads with the shorthand and copied pagination
objects with `paginationOpts`. Move eligibility filters before bounded reads by
expressing them in the engine. Replace recognized unbounded relationship
collections with declared many pages and authenticated continuation endpoints.
Consumer diagnostics identify these patterns when kit/native provenance is known;
predicate movement has no automatic fix. Keep declarations in root
`relations.ts`/`querying.ts` and contracts and Query registries in their domain.

The [packed executable example](./test/fixture-packed-querying/convex/) includes
domain tables, contracts, authenticated API adapters, one/self/named/many/junction
edges, and child continuation. Its `.template` files become ordinary TypeScript
in isolated consumers; `bun run test:package:querying` installs the tarball on
installed and minimum peers, checks strict declarations and consumer rules, and
runs the full independent stress oracle and focused tie, output, replay, and
authorization-revocation probes. For a bounded anonymous local native proof,
run `node scripts/smoke-packed-querying.mjs <retained-packed-proof-directory>`
after the package check. It uses the same tarball and central default budgets.
Package publishing and application
migration remain separate work.

### `cvx-kit/auth`

`createAuthFunctions` builds the six auth-aware constructors from injected
policy — nothing in the kit imports your app's singletons:

```ts
import { createAuthFunctions } from 'cvx-kit/auth'
import { action, internalAction, internalMutation, mutation, query } from './_generated/server'

export const {
	authQuery,
	authMutation,
	authAction,
	adminQuery,
	adminMutation,
	adminAction,
	systemMutation,
	systemAction,
	include,
} = createAuthFunctions<DataModel>({
	query,
	mutation,
	action,
	internalMutation,
	internalAction,
	getAuthUser: (ctx) => authKit.getAuthUser(ctx),
	verifyMembership: async ({ userId, organizationId }) => {
		const memberships = await authKit.workos.userManagement.listOrganizationMemberships({
			organizationId,
			userId,
			statuses: ['active'],
		})
		const m = memberships.data.find((c) => c.userId === userId)
		return m ? { organizationId: m.organizationId, roleSlug: m.role.slug } : null
	},
	// resolveOrganization: async ({ ctx, user }) => { /* org+role from app tables */ },
	wrapDB: (ctx) => triggers.wrapDB(ctx),
})
```

Actions re-verify membership live and fail closed; mutations get the trigger
registry structurally; `include()` bounds every read (default 100 rows).
`resolveOrganization` derives org and role from your own tables, enabling
identity providers whose tokens carry no org claims.

Convex evaluates a function's whole static import graph on every request, and
queries and mutations cannot use dynamic `import()`. Passing `triggers` here
makes every module that imports these constructors, queries included, load
every domain the trigger registry imports. Split the constructors:

```ts
// convex/functions/base.ts — no trigger import
export const base = {
	query,
	action,
	internalQuery,
	internalAction,
	getAuthUser,
	mapRole,
	adminRoles,
}
// convex/functions/read.ts — never imports the trigger registry
export const { authQuery, adminQuery, authAction, include } = createAuthReaders<DataModel>(base)
// convex/functions/write.ts
export const { authMutation, systemMutation } = createAuthFunctions<DataModel>({
	...base,
	mutation,
	internalMutation,
	triggers,
})
```

Query and action modules import only from `read.ts`. `createAuthReaders`
shares the implementation, so identity, tenancy, rules, and role gates match;
it has no mutation constructors. `createEffectAuthFunctions` has no reader
variant yet.

### `cvx-kit/effect` — commands and queries

Use the Effect API for new commands. Install Effect `>=4.0.1 <5`, bind host
policies once with `createEffectFoundation`, and declare each handler inside
`command({...})` beside its schemas and audit policy.

<!-- packed-effect-example -->

```ts
import { createEffectFoundation } from 'cvx-kit/effect'
import type { AuditEntryInput } from 'cvx-kit/components/foundation'
import { k } from 'cvx-kit/k'

type Host = {
	actorId: string
	rename: (id: string, title: string) => Promise<void>
	appendAudit: (entry: AuditEntryInput) => Promise<void>
}
const { Command } = createEffectFoundation({
	observability: {
		enabled: false,
		classifyError: () => ({ outcome: 'failed', errorCode: 'RENAME_FAILED' }),
	},
	writeAudit: (host: Host, entry) => host.appendAudit(entry),
})
const renameInput = k.object({ id: k.string(), title: k.string() })
export const commands = Command({
	context: (host: Host) => host,
	operations: ({ command }) => ({
		'documents.rename': command({
			input: renameInput,
			result: k.object({ ok: k.literal(true) }),
			classification: 'business',
			handler: async (input, context) => {
				await context.rename(input.id, input.title)
				return { ok: true as const }
			},
			audit: ({ command }, context) => ({
				operation: 'documents.rename',
				actorId: context.actorId,
				aggregate: { type: 'document', id: command.id },
			}),
		}),
	}),
})
export const executeRename = (input: k.input<typeof renameInput>, host: Host) =>
	commands.exec('documents.rename', input, host)
```

`exec` returns a lazy Effect even for ordinary async handlers. Shared
`effectApiBuilder` constructors provide invocation-local
services and execute it; domain code can compose `Effect.gen` and `Effect.fn`
without starting another runner. Commands validate inputs and results, enforce
permissions and guards, and write audit entries in the mutation transaction.
See [commands](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/commands.md), [complete Effect wiring](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/effect.md),
and [authenticated builders](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/auth.md).

The old `Foundation.Command` Promise facade is **deprecated** and retained for
existing consumers. Its separate executor handler options are covered only in
the [compatibility reference](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/commands-legacy.md). The Foundation
component and its transaction result helpers remain available.

### `cvx-kit/components/approvals` (component)

Declarative approval workflows (decision / branch / mutation / action /
notify) with quorum, maker-checker, expiry, compatibility keys, durable
execution via a nested `@convex-dev/workflow`, and its own audit trail via a
nested `convex-audit-log`. Tenancy is an opaque `scopeRef`; callbacks are
function handles — the component never imports host code.

```ts
// convex/convex.config.ts
import approvals from 'cvx-kit/components/approvals/convex.config'
app.use(approvals)
```

## Application lint rules

The TypeScript plugin `cvx-kit/oxlint` checks applications using the kit against
[`conventions.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/conventions.md). It targets `convex/`, including
public adapters, domain modules, root facades, and locally authored components.
Load it in your application's `.oxlintrc.json` and select rules:

```json
{
	"jsPlugins": [{ "name": "cvx", "specifier": "cvx-kit/oxlint" }],
	"rules": {
		"cvx/project-structure": "error",
		"cvx/root-wiring-only": "error",
		"cvx/application-orchestration": "error",
		"cvx/internal-function-ownership": "error",
		"cvx/domain-file-responsibilities": "error",
		"cvx/reserved-domain-file-anatomy": "error",
		"cvx/no-raw-builders": "error",
		"cvx/no-handwritten-references": "error",
		"cvx/domain-import-boundaries": "error",
		"cvx/public-functions-in-api": "error",
		"cvx/thin-api-adapters": "error",
		"cvx/root-facade-ownership": "error",
		"cvx/no-inline-enums": "error",
		"cvx/no-unbounded-reads": "error",
		"cvx/no-manual-timestamps": "error",
		"cvx/component-boundaries": "error",
		"cvx/no-component-env": "error",
		"cvx/schema-file-boundaries": "error",
		"cvx/no-internal-reexports": "error",
		"cvx/public-api-first": "error",
		"cvx/named-private-helpers": "error"
	}
}
```

With Vite+, put those fields under `lint` in `vite.config.ts`. Each rule accepts
`{ "convexDir": "path/to/convex" }` when your backend directory differs from
`convex/`. Generated files and tests are excluded from source-code rules. `project-structure`
inspects the whole backend for directory ownership, colocated runnable tests, and
module cycles. Run Oxlint on the whole backend, including `convex.config.ts`;
changed-file-only lint cannot guarantee a project scan. No application-owned
architecture test framework is required. The plugin also exports `checkArchitecture()`
for tools that need project diagnostics directly, named `rules`, and `RuleName`. Verified with
Oxlint 1.87.0 and Vite+ 1.1.0. See [rule coverage and limitations](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/oxlint.md)
and the [migration from the initial 0.1.4 plugin](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/upgrading.md).

Table-derived schemas are built on first access. Effect Query and Command registries
build on their first execution or `expose()` call; tests can force validation with
`checkArchitecture({ registries: [queries, commands] })`. For expensive contract
declarations, `defineDomainContract(() => ({ ... }))` builds once on first read,
preserving the same inferred types as the object form.

Repository checks and the enforced library rules are documented in
[`tools/oxlint/README.md`](https://github.com/ImRLopezAG/cvx-kit/blob/main/tools/oxlint/README.md). Run `bun run lint` for
anti-slop and architecture checks, `bun run test:lint` to test the custom
rules, and `bun run check` for the full Vite+ lint and formatting check.

## Component authoring conventions

This package follows the official Convex component template
(`get-convex/templates/template-component`; see
https://docs.convex.dev/components/authoring):

- Components live in `src/components/<name>` with their own
  `convex.config.ts`, `schema.ts`, functions, and **checked-in
  `_generated/`** (required for npm-distributed components).
- Hosts mount via the `./components/<name>/convex.config` subpath export and call the
  component only through its client class — never its tables directly.
- `bun run build:codegen` re-runs `convex codegen --component-dir` for both
  components before building.
- Consumers test in-memory via the `cvx-kit/test` export:

```ts
import { convexTest } from 'convex-test'
import { registerApprovals, registerFoundation } from 'cvx-kit/test'

const t = convexTest(appSchema, modules)
registerFoundation(t)
registerApprovals(t)
```

## Releasing

Every release also creates a GitHub Release whose notes are the matching
[CHANGELOG](https://github.com/ImRLopezAG/cvx-kit/blob/main/CHANGELOG.md) section (extracted by
`scripts/extract-changelog.mjs` in the release workflow).

### Before a release: push to a local backend

convex-test does not validate exported validators the way the Convex backend
does: it accepts shapes the backend refuses at push (a record with literal keys,
for example), and it always loads the schema, so an index declared in a module a
function does not import goes unnoticed. The test suite cannot catch these, so
before a release run the packed scripts that push to a local deployment with
`npx convex dev --once`: `bun run test:package:variants`
(`scripts/test-packed-variants.mjs`), `node scripts/test-packed-compact-pagination.mjs`,
`bun run test:package:variant-querying` (`scripts/test-packed-variant-querying.mjs`)
and the `smoke-packed-*` scripts (`bun run test:package:smoke:effect`,
`test:package:smoke:bun`, `test:package:smoke:npm`,
`node scripts/smoke-packed-querying.mjs <dir>`). They start an anonymous local
backend; none of them needs a cloud deployment or a login.

### OIDC setup

Publishing uses [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
(OIDC) — no tokens stored anywhere. The release workflow authenticates via
GitHub's OIDC and npm generates provenance attestations automatically.

Merge the version bump and changelog into `main`, then wait for successful CI
on that exact commit before pushing its `v<version>` tag. The tag triggers
`.github/workflows/release.yml`, which checks the main CI result, builds and
validates the package and skill documentation, and publishes to npm.

One-time setup (already-published package required first):

1. First publish is manual: `npm publish --access public` locally.
2. On npmjs.com → package → Settings → Trusted Publisher: GitHub Actions,
   owner `ImRLopezAG`, repository `cvx-kit`, workflow `release.yml`,
   environment `npm`.
3. Create the `npm` environment in the GitHub repo settings.

## Roadmap

See [ROADMAP.md](https://github.com/ImRLopezAG/cvx-kit/blob/main/ROADMAP.md) for milestones.

Optional request context can be added through the existing Effect API adapter's
`context` callback. Bind selected registries with `commands.withContext(value)`
and consume `ctx.commands.exec(name, input)` through the application's existing
function helper names. Keep dependencies local to each feature; explicit execution
and input-only command handlers remain supported. See [optional context injection](https://github.com/ImRLopezAG/cvx-kit/blob/main/skills/cvx-kit/references/command-context.md).
