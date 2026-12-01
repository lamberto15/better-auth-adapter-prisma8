---
"better-auth-adapter-prisma8": minor
---

Support Prisma 8.0.0-rc.25, add SQLite, MySQL, MariaDB and MongoDB, and support more of Prisma 8. The minimum `@prisma/orm-postgres` is now 8.0.0-rc.21.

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
