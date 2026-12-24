# better-auth-adapter-prisma8

[![CI](https://github.com/lamberto15/better-auth-adapter-prisma8/actions/workflows/ci.yml/badge.svg)](https://github.com/lamberto15/better-auth-adapter-prisma8/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/better-auth-adapter-prisma8.svg)](https://www.npmjs.com/package/better-auth-adapter-prisma8)
[![license](https://img.shields.io/npm/l/better-auth-adapter-prisma8.svg)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/lamberto15/better-auth-adapter-prisma8/badge)](https://scorecard.dev/viewer/?uri=github.com/lamberto15/better-auth-adapter-prisma8)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/14766/badge)](https://www.bestpractices.dev/projects/14766)

Use [Better Auth](https://better-auth.com) with **Prisma 8** (Prisma Next, the
contract-first version of Prisma).

- **Works with PostgreSQL, SQLite, MySQL, MariaDB and MongoDB.**
- **Writes the auth models into your Prisma contract for you**, as PSL or
  TypeScript, next to your own models and without touching them.
- **Passes Better Auth's official adapter test suite** against a real
  database for every supported database, on every change.

## Requirements

| | Version |
| --- | --- |
| Node.js | 22.18 or later, or 24.11 or later |
| Better Auth | 1.7 or later |
| Prisma 8 | 8.0.1 or later (`@prisma/orm-*` packages and the `prisma` CLI) |
| PostgreSQL | 15 or later |

Prisma 8 itself is Generally Available on PostgreSQL. Its SQLite, MySQL,
MariaDB and MongoDB packages are still Early Access (`8.0.1-ea.0`), so a later
Prisma release may change them.

You need a Prisma 8 project first: a `prisma.config.ts`, a contract file and a
`db` client. If you don't have one yet, `npx prisma orm init` creates it.

## Getting started

These steps use PostgreSQL. For another database, see
[Databases](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/databases.md): only the install line and `provider` change.

### 1. Install

```bash
npm install better-auth better-auth-adapter-prisma8
```

`@prisma/orm-postgres` and `pg` are already in a Prisma 8 PostgreSQL project.

### 2. Add the adapter to Better Auth

```ts
// src/auth.ts
import { betterAuth } from "better-auth";
import { prisma8Adapter } from "better-auth-adapter-prisma8";
import { db } from "./prisma/db"; // your Prisma 8 client

export const auth = betterAuth({
  database: prisma8Adapter(db, {
    provider: "postgresql",
    transaction: true,
  }),
  emailAndPassword: { enabled: true },
});
```

`transaction: true` makes Better Auth's multi-step writes all-or-nothing.
Keep it on unless you use MongoDB, which has no transactions.

### 3. Add the auth models to your contract

```bash
npx auth generate
```

This adds `User`, `Session`, `Account`, `Verification` and the models of any
Better Auth plugins you enabled to the contract file named in
`prisma.config.ts`. Your own models are left as they are. Run it again
whenever you add a plugin: it adds the new models, and the new fields on
models you already have.

### 4. Update your database

```bash
npx prisma contract emit
npx prisma db update        # development: apply the contract directly
```

For production, create and apply a migration instead:

```bash
npx prisma migration plan --name add_auth
npx prisma db migrate
```

That's it. Better Auth now reads and writes through your Prisma 8 client. If
the contract is ever missing something Better Auth needs, `npx auth check` and
the first request tell you exactly what.

## Options

```ts
prisma8Adapter(db, {
  provider: "postgresql",
  // all of these are optional:
  transaction: true,
  schema: "public",
  idGenerator: undefined,
  usePlural: false,
  debugLogs: false,
});
```

| Option | Default | What it does |
| --- | --- | --- |
| `provider` | *required* | Your database: `"postgresql"`, `"sqlite"`, `"mysql"`, `"mariadb"` or `"mongodb"`. Must match the Prisma package your `db` comes from. |
| `transaction` | `false` | Run Better Auth's multi-step writes in a database transaction, so they roll back together on error. **Set it to `true`** (not available on MongoDB). |
| `schema` | `"public"` | PostgreSQL only. The schema your auth models live in. `generate` puts them in a matching `namespace` block. |
| `idGenerator` | none | Let Prisma create ids: `"cuid2"`, `"ulid"`, `"nanoid"` or `"ksuid"`. Leave Better Auth's `advanced.database.generateId` unset when you use it. |
| `usePlural` | `false` | Set to `true` if your table names are plural (`users`, `sessions`). |
| `debugLogs` | `false` | Log every adapter call. Accepts Better Auth's adapter debug-log options. |

Better Auth's own id options also work: `advanced.database.generateId: "uuid"`
(UUIDv7 on PostgreSQL) or `"serial"` (auto-increment numbers). See
[Ids](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/contract-generation.md#ids).

## What's supported

| Feature | PostgreSQL | SQLite | MySQL / MariaDB | MongoDB |
| --- | :---: | :---: | :---: | :---: |
| Better Auth's official adapter tests | ✅ all | ✅ all | ✅ all | ✅ all that apply¹ |
| Contract generation (PSL and TypeScript) | ✅ | ✅ | ✅ | ✅ |
| Transactions (`transaction: true`) | ✅ | ✅ | ✅ | ❌ |
| Joins (`advanced.database.joins: true`) | one query² | one query² | one query² | one extra query per model |
| Numeric ids (`generateId: "serial"`) | ✅ | ✅ | ✅ | ❌ |
| UUID ids (`generateId: "uuid"`) | made by Prisma (UUIDv7) | made by Better Auth | made by Better Auth | made by Better Auth |
| Contract check (`npx auth check` and before the first request) | ✅ | ✅ | ✅ | ✅ |
| Array fields (`string[]`, `number[]`) | native arrays | stored as JSON | stored as JSON | native arrays |
| Enum fields | text enum with a check | `String` | `String` | `String` |

¹ Better Auth itself doesn't run its transaction and numeric-id tests on MongoDB.
² When the contract declares the relation, which generated contracts do.
Otherwise, one extra query per joined model.

Better Auth's own migrate command (`npx auth migrate`) isn't supported: use
Prisma's migrations, as in step 4.

## Documentation

- [Databases](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/databases.md): setup and notes for each database.
- [Contract generation](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/contract-generation.md): what `generate` writes,
  where, and how it merges into an existing contract.
- [Upgrading](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/upgrading.md): moving to a new version of this adapter or
  of Prisma 8.
- [Troubleshooting](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/troubleshooting.md): common errors and their fixes.
- [How it works](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/internals.md): transactions, joins, dates, row-level
  security.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md)
for setup and running the tests. Report security issues privately, as described
in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
