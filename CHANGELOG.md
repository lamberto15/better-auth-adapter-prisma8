# Changelog

## 0.8.0

### Minor Changes

- [#81](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/81) [`a088959`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/a088959aedbcef0400605866400d1a1dfd2e2093) Thanks [@lamberto15](https://github.com/lamberto15)! - Support the official Prisma 8 release (8.0.1), fix a race in one-time tokens, and generate missing fields. Prisma 8 release candidates are no longer supported. See [Upgrading from 0.7 to 0.8](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/upgrading.md#from-07-to-08).
  
  **Security**
  
  - On SQL databases, requests sent at the same moment could each use the same one-time token (a magic link or a password reset, for example). Now only one of them gets it. Reproduced on PostgreSQL; SQLite, MySQL and MariaDB used the same code. MongoDB was not affected.
  - Concurrent increments of the same counter no longer lose one another.
  
  **Prisma 8.0.1**
  
  - Queries and writes use the 8.0 ORM API.
  - New contracts state the capabilities Prisma now requires, starting from the oldest supported database version. Add them to an existing contract by hand.
  - `BigInt` fields accept and return numbers, and new contracts use `BigInt(as: number)`.
  - Prisma's SQLite, MySQL, MariaDB and MongoDB packages are still Early Access.
  
  **Requirements**
  
  - Node.js 22.18 or later, or 24.11 or later. Babel 8, which now parses TypeScript contracts, and the Prisma 8 CLI need it.
  
  **New**
  
  - `npx auth generate` adds the fields, relations and indexes a plugin needs to models already in your contract, in PSL and TypeScript. Before, it said "already up to date". When an edit isn't safe, it changes nothing and prints what to add.
  - `npx auth check` and the first request report everything your contract is missing for your Better Auth configuration, in one message.

## 0.7.1

### Patch Changes

- [#62](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/62) [`8531bc4`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/8531bc409a49aad130e1b8f37b9c1713a10c1e13) Thanks [@lamberto15](https://github.com/lamberto15)! - Generated contracts now name Better Auth's current CLI, `npx auth generate`, in their header comment. The old `@better-auth/cli` package is deprecated.
  
  The documentation is reorganized into a getting-started guide in the README plus guides for each database, upgrading from 0.6 and troubleshooting.

## 0.7.0

### Minor Changes

- [#59](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/59) [`dc81702`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/dc8170249db0e6913820c0bfa63aa60c3f0a6bf9) Thanks [@lamberto15](https://github.com/lamberto15)! - Support Prisma 8.0.0-rc.25, add SQLite, MySQL, MariaDB and MongoDB, and support more of Prisma 8. The minimum `@prisma/orm-postgres` is now 8.0.0-rc.21.
  
  **Prisma 8.0.0-rc.25**
  
  - `generate` writes PSL that current Prisma accepts: `// use prisma-8` on the first line, `@onCreate(now()) @onUpdate(now())` instead of `@updatedAt`, and `@onCreate(uuid(7))` instead of `@default(uuid(7))`. Before this release, `prisma contract emit` rejected freshly generated PSL.
  - `generate` writes TypeScript contracts with `field.column(type.X())`, because Prisma removed field presets such as `field.text()`.
  - Dates work with both kinds of date column: `DateTime` takes a JS `Date`, and Temporal columns still get a `Temporal.Instant`. The adapter reads each field's codec from `db.contract`.
  
  **New databases.** `provider` now accepts `"sqlite"`, `"mysql"`, `"mariadb"` and `"mongodb"`. Install the matching `@prisma/orm-*` package, which is an optional peer. Better Auth's official adapter suite runs against each one.
  
  - On MongoDB, transactions aren't available, and `consumeOne`/`incrementOne` use atomic single-document operations.
  - On SQLite/MySQL/MariaDB, `@prisma/orm-postgres` is still needed for its query helpers.
  
  **Contract generation**
  
  - JSON fields are `jsonb` on Postgres in both PSL and TypeScript.
  - Better Auth string-literal fields become Prisma text enums on Postgres. Values stay the exact strings.
  - A non-`public` `schema` is written as a namespace.
  - A unique foreign key gets a one-to-one back-relation.
  - TypeScript autoincrement ids use `.default(autoincrement())`.
  - A new `idGenerator` option (`"cuid2" | "ulid" | "nanoid" | "ksuid"`) lets Prisma generate ids.
  - Merging into an existing `contract.ts` works on TypeScript 6 and 7. It now parses with `@babel/parser` instead of the TypeScript compiler API, and it also finds models declared at module scope, as contracts that use RLS require.
  
  **Joins.** A join runs as a single SQL query with `.include()` when the contract declares the matching relation. Otherwise it falls back to the batched query.

## 0.6.1

### Patch Changes

- [#47](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/47) [`b18e08b`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/b18e08b00a8d81bf6d7dbab1f88f2c1ffc2611d5) Thanks [@lamberto15](https://github.com/lamberto15)! - Now tested against `@prisma/orm-postgres` 8.0.0-rc.17 (was rc.11) and Better Auth 1.7.7. No code changes; the supported peer range (`^8.0.0-rc.8`) is unchanged and already includes rc.17.

## 0.6.0

### Minor Changes

- [#37](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/37) [`66e6200`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/66e62007b6a29881498b198ccc904090e10af59c) Thanks [@lamberto15](https://github.com/lamberto15)! - The optional `typescript` peer dependency now requires TypeScript 6 (`^6.0.0`, was `^5.6.0`). It is only used to merge new models into an existing `contract.ts`; PSL contracts are unaffected.

## 0.5.2

### Patch Changes

- [#35](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/35) [`cf5bae8`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/cf5bae876944da64c6eb9e31028c551f263b93eb) Thanks [@lamberto15](https://github.com/lamberto15)! - Rewrote the README to focus on getting started (install, quick start, options, contract generation, transactions, limitations); implementation details moved to `docs/` on GitHub. No code changes. Now tested against Better Auth 1.7.5 and `@prisma/orm-postgres` 8.0.0-rc.11.

## 0.5.1

### Patch Changes

- [#7](https://github.com/lamberto15/better-auth-adapter-prisma8/pull/7) [`9b29c1b`](https://github.com/lamberto15/better-auth-adapter-prisma8/commit/9b29c1b92c76c38d7d08c186a4620a07fbe65494) Thanks [@lamberto15](https://github.com/lamberto15)! - Fixed a TOCTOU file-system race in contract discovery (`readIfExists`, used by the `generate` CLI path): it checked a file with `stat(path)` and then read it with a separate `readFile(path)` call, so whatever the path resolved to could change between the two operations. Now checks and reads through a single open file handle instead, so both operations are pinned to the exact file that was opened. Flagged by CodeQL (`js/file-system-race`); real-world exploitability was narrow (a local CLI reading the developer's own project file, not a networked or multi-tenant surface), but the fix was simple and correct so no reason not to take it.

All notable changes to this package are documented here. Format loosely
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this package
does not yet tag releases in git, so entries are grouped by npm version only.

## 0.5.0

`0.4.0` was published without its own changelog entry — this repo has no git
history to bisect exactly what was in the tree at that publish, so its
changes are folded into this entry rather than guessed at retroactively.
Everything below shipped across `0.4.0` and `0.5.0` together.

### Added
- **`supportsUUIDs: true` on PostgreSQL.** `advanced.database.generateId:
  "uuid"` now generates a time-ordered (v7) id via the ORM runtime instead of
  Better Auth generating it in application code — matching what
  `@better-auth/kysely-adapter`, `@better-auth/drizzle-adapter`, and
  `@better-auth/prisma-adapter` all declare for their own Postgres target.
  Both contract generators gained a `useUUID` option (mirroring
  `useNumberId`'s existing shape) using Prisma 8's dedicated id preset —
  `field.id.uuidv7String()` in TypeScript, `@default(uuid(7))` in PSL — which
  are confirmed, by reading `@prisma/orm-target-postgres`'s default-function
  registry directly, to lower to the identical internal representation, so
  PSL- and TypeScript-authored contracts generate ids the same way.
  Generation is client-side (no database function, no PostgreSQL version
  floor); the id column is `character(36)`, not the plain `text` every
  foreign key gets, but — unlike `useNumberId`'s `Int` id — needs no FK
  retyping, verified directly that Postgres's "character" type family
  interoperates with `text` for FK constraints and equality. `false` on
  SQLite, where nothing in that lane emits a matching preset.

  An earlier draft of this used a raw `.defaultSql("gen_random_uuid()")`
  default instead of the dedicated preset, out of an unverified assumption
  that the preset's `character(36)` column would need every foreign key
  retyped the same way `useNumberId`'s `Int` id does. Direct testing (a
  `character(36)` primary key against a plain `text` foreign key, through
  both raw SQL and the real adapter) showed that assumption was wrong before
  it shipped.
- Native join pushdown for `advanced.database.joins: true`: `findOne`/`findMany`
  now batch every joined model into a single `.where(f => f.to.in([...]))`
  query instead of relying on Better Auth's per-row `handleFallbackJoin`
  fallback. Turns an N-row `findMany` from `1 + N` queries into
  `1 + (joined models)`, verified against the official conformance suite's
  `joins` suite and dedicated unit tests asserting the query is batched.
- `advanced.database.joins`-driven `db.orm.*.include(...)` is intentionally
  **not** used — the adapter has no access to a contract's declared ORM
  relations, only the column pair Better Auth already resolves, so batching
  (not a single SQL `JOIN`) is the safe primitive here. Documented in the
  README's known-limitations section.
- `test:offline` npm script — the full mocked suite, excluding the live
  conformance suite, so `prepublishOnly` never depends on `LIVE_PG_URL`
  pointing at a real database.
- A connection preflight in the live conformance suite: a bad `LIVE_PG_URL`
  now fails immediately with the actual cause (password redacted) instead of
  four `Caused by:` levels deep in a "Database error while reading contract
  marker" message. Also warns with an estimated runtime when round-trip
  latency is high, since the suite's cost is entirely per-statement (~10,000
  sequential statements — a hosted database an ocean away can look
  indistinguishable from a hang).
- README: a configuration-options reference table (`provider`, `schema`,
  `debugLogs`, `usePlural`, `transaction`).

### Fixed
- **`in`/`not_in` ignored `mode: "insensitive"`.** `insensitive` was computed
  but never applied in those branches — `not_in` silently *failed to exclude*
  differently-cased rows, the auth-bypass direction. Now expanded to one
  `ILIKE` per member, with wildcard escaping preserved.
- **`select` was never mapped from schema field names to column names.** The
  factory pre-maps `where[].field` but hands `select` through as raw schema
  keys; any model using Better Auth's `fields` remapping (e.g.
  `email → email_address`) crashed on every `select`. Fixed in `findOne`,
  `findMany`, and `create`.
- **`supportsArrays` was left at the factory's `false` default** despite this
  package's own generators emitting native Postgres array columns
  (`String[]` / `field.text().many()`), so Better Auth JSON-stringified
  arrays into `text[]` columns and crashed with a bare
  `Cannot read properties of undefined (reading 'codecId')`. Now declared
  `true` on `postgresql`.
- **Packaging: `@prisma/orm-postgres` was only a devDependency**, despite
  `src/prisma8-adapter.ts` having a runtime *value* import from
  `@prisma/orm-postgres/orm-client` (`and`/`or`/`not`). Moved to
  `peerDependencies` — this was a ship-blocker for anyone installing under
  pnpm's isolated `node_modules` layout.
- README/`package.json` drift: the peer-dependency table didn't reflect the
  `@prisma/orm-postgres` fix above.

### Testing
- The official conformance suite (`official-adapter-suite.integration.test.ts`)
  now derives both its DDL and its Prisma contract from
  `getAuthTables(options)` on every schema change, instead of a fixed
  four-model script. This closed 78 previously-skipped tests and fixed 96
  failing ones (fixture bugs: leaked connection pool per schema change,
  FK columns typed as the id type even when referencing a non-`id` column,
  a missing `issuer` column required by Better Auth 1.7.2, `onDelete`
  defaulting to `NO ACTION` instead of `cascade`). Wired up the two suites
  the package exports but this fixture never ran (`joinsTestSuite`,
  `authFlowTestSuite`). Result: **460/460**, nothing skipped, across every
  suite `@better-auth/test-utils/adapter` exports.
- Added unit regression tests for the `in`/`not_in`/`select`/array/UUID-id
  fixes above, and for the native join batching (asserting the joined-model
  query log shows `.in(...)`, never a per-row `.eq(...)`). 721 tests total
  across the mocked suite; 460/460 in the live conformance suite.

## 0.3.3

TypeScript contract merging (`generate` re-runs against an existing
`contract.ts`) now merges automatically via the real TypeScript compiler API,
for the recognized shape — closing the last gap left by 0.3.2. Anything
outside that recognized shape still fails loudly with paste-by-hand
instructions rather than guessing.

## 0.3.2

**Data-loss fix.** `0.2.0`–`0.3.1` assumed `@better-auth/cli`'s `generate`
would *append* new models when a `createSchema` hook returned `append: true`.
It doesn't — it always overwrites the whole file with whatever `code` is
returned, no append step at all. This could silently replace an existing
`contract.prisma`/`contract.ts` with only the newly-added models, losing
everything else in it. Fixed: PSL merges into a complete file before
returning it; TypeScript merging fell back to failing loudly with
paste-by-hand instructions instead of writing anything (full auto-merge for
TypeScript arrived in 0.3.3).

If `generate` ever overwrote a contract for you on `0.2.0`–`0.3.1`, restore
it from git history and re-run on `0.3.2` or later.

## 0.1.0 – 0.3.1

`0.1.0` was published against an incorrect reading of the Prisma 8 API
entirely (wrong model path, non-existent import paths). There is no
migration path from `0.1.0` other than upgrading past it.
