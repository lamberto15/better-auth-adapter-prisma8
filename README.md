# better-auth-adapter-prisma8

[![CI](https://github.com/lamberto15/better-auth-adapter-prisma8/actions/workflows/ci.yml/badge.svg)](https://github.com/lamberto15/better-auth-adapter-prisma8/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/better-auth-adapter-prisma8.svg)](https://www.npmjs.com/package/better-auth-adapter-prisma8)
[![license](https://img.shields.io/npm/l/better-auth-adapter-prisma8.svg)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/lamberto15/better-auth-adapter-prisma8/badge)](https://scorecard.dev/viewer/?uri=github.com/lamberto15/better-auth-adapter-prisma8)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/14766/badge)](https://www.bestpractices.dev/projects/14766)

A [Better Auth](https://better-auth.com) database adapter for **Prisma 8**
(Prisma Next, the contract-first version of Prisma).

- Stores users, sessions, accounts and plugin data through Prisma 8's
  `db.orm` runtime on PostgreSQL.
- Generates your Prisma contract (PSL or TypeScript) with
  `@better-auth/cli generate`, and adds to an existing contract without
  overwriting your own models.
- Passes Better Auth's official adapter test suite in full, with nothing
  skipped, against real PostgreSQL, SQLite, MySQL and MariaDB databases on
  every change, and on MongoDB minus the transaction and numeric-id suites,
  which Better Auth itself doesn't run there.

## Install

```bash
pnpm add better-auth-adapter-prisma8
```

`@better-auth/core` and `@prisma/orm-postgres` (8.0.0-rc.21 or later) are peer
dependencies, which a Prisma 8 PostgreSQL app already has, along with `pg`,
which Prisma 8 requires. On SQLite, MySQL, MariaDB or MongoDB, also install
that database's façade, `@prisma/orm-sqlite`, `@prisma/orm-mysql`,
`@prisma/orm-mariadb` or `@prisma/orm-mongo` (8.0.0-rc.25 or later); `@prisma/orm-postgres` is still
needed, for its database-independent query helpers. `typescript` (6 or 7) is
an optional peer dependency, needed only if your contract is written in
TypeScript. Merging into an existing `contract.ts` uses a bundled parser, not
your `typescript`, so it works the same on TypeScript 6 and 7.

## Quick start

```ts
import { betterAuth } from "better-auth";
import { prisma8Adapter } from "better-auth-adapter-prisma8";
import { db } from "./db"; // your Prisma 8 client, from '@prisma/orm-postgres/runtime'

export const auth = betterAuth({
  database: prisma8Adapter(db, {
    provider: "postgresql",
    transaction: true, // recommended, see Transactions below
  }),
});
```

### Configuration options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` | `"postgresql" \| "sqlite" \| "mysql" \| "mariadb" \| "mongodb"` | *required* | The Prisma 8 façade your client comes from (see [MongoDB](#mongodb) for its differences). |
| `schema` | `string` | `"public"` | The PostgreSQL schema your auth models live in (`db.orm.<schema>.<Model>`). Ignored elsewhere: those clients are flat (`db.orm.<Model>`). |
| `transaction` | `boolean` | `false` | Run Better Auth's multi-step writes in a real database transaction. **Recommended: `true`.** |
| `usePlural` | `boolean` | `false` | Set if your model/table names are plural. |
| `debugLogs` | `DBAdapterDebugLogOption` | `false` | Passed through to Better Auth's adapter debug logging. |

## Generating the contract

Let the Better Auth CLI write the auth models into your Prisma contract, then
run Prisma's usual migration steps:

```bash
npx @better-auth/cli generate    # writes to the contract in prisma.config.ts

npx prisma contract emit
npx prisma migration plan
npx prisma db migrate
```

- **The file type sets the format:** `contract.prisma` gets PSL, and
  `contract.ts` gets Prisma's TypeScript builder. Use `--output <path>` to
  pick a different file.
- **Running it again is safe.** Missing models are added and everything else
  is left as it is. If a TypeScript contract has an unusual structure,
  `generate` stops and shows you what to paste in, rather than guessing.
- **Plugins are included:** tables from your enabled Better Auth plugins,
  with their relations and indexes.

Details: [contract generation](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/contract-generation.md).

## Transactions

Set `transaction: true`. With the default `false`, Better Auth runs multi-step
writes without a transaction (that's Better Auth's own default), so a failure
partway through can leave some writes behind. With `true`, they run in a real
database transaction and roll back together on error.

## MongoDB

Pass a client from `@prisma/orm-mongo/runtime` with `provider: "mongodb"`:

```ts
import mongo from "@prisma/orm-mongo/runtime";
const db = mongo({ contract, url: process.env.DATABASE_URL! });
export const auth = betterAuth({ database: prisma8Adapter(db, { provider: "mongodb" }) });
```

- `generate` writes Mongo PSL or TypeScript: one collection per Better Auth
  table (named like the table, which is how the adapter finds it:
  `db.orm.<collection>`), ids stored as `ObjectId` under `_id` (like Better
  Auth's own MongoDB adapter), or as `String` with `generateId: "uuid"` or a
  custom generator. Then `prisma contract emit` and `prisma db init`.
- **No transactions.** Prisma 8's Mongo client has none, so `transaction: true`
  throws. Single-row operations that need atomicity (consuming a
  verification token, incrementing a counter) use MongoDB's atomic
  `findOneAndDelete` / `findOneAndUpdate` and are race-free without one.
- MongoDB has no foreign keys: nothing cascades on delete, and the contract has
  no defaults (Better Auth applies them on write). Numeric ids
  (`generateId: "serial"`) aren't supported, same as Better Auth's own adapter.
- `count` reads the matching ids, because the Mongo ORM has no count yet.
- The package still imports `@prisma/orm-postgres`, so install it alongside
  `@prisma/orm-mongo`.

## Limitations

- **PostgreSQL, SQLite, MySQL 8.4+, MariaDB 10.11+ and MongoDB.** See
  [MongoDB](#mongodb) for what differs there.
- **No array columns outside PostgreSQL.** `string[]`/`number[]` fields are
  stored as JSON text. On MySQL/MariaDB, a string column that is not a key,
  indexed, sortable or defaulted is `TEXT`; the rest are `varchar(191)`.
- **Case-insensitive matching is ASCII-only on SQLite** (its `LIKE`). On
  MySQL/MariaDB, case-sensitive comparisons are byte-exact whatever the
  column's collation.
- **Migrations go through Prisma.** Use `generate` plus Prisma's own
  migration commands; Better Auth's built-in migrate command isn't supported.
- **Joins are batched, not a single SQL `JOIN`.** With
  `advanced.database.joins: true`, each joined model is fetched in one extra
  query for all rows.
- **Enum fields become `String`** with a comment listing the allowed values.

More on how it works: [internals](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/internals.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, running the tests (including
the live PostgreSQL suite), and how releases work. Report security issues
privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
