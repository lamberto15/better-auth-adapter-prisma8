# How the adapter works

Background for contributors and the curious. You don't need any of this to
use the adapter; see the [README](../README.md) for that.

## Why this isn't a port of the Prisma 7 adapter

Prisma 8 ("Prisma Next") has a different query API from the classic
`PrismaClient` that Better Auth's own `prismaAdapter` targets, so this adapter
was written from scratch:

- **Models are namespaced.** It's `db.orm.public.User` on PostgreSQL, not
  `prisma.user`.
- **Filters are functions over fields**, not nested objects:
  `.where((u) => u.email.eq(x))` instead of `{ email: { equals: x } }`. The
  operators are `eq`, `neq`, `gt`, `lt`, `gte`, `lte`, `like`, `ilike`, `in`,
  `notIn`, `isNull` and `isNotNull`. `and` / `or` / `not` are standalone
  functions from `@prisma/orm-postgres/orm-client`.
- **Writes come in three forms**, and choosing the form is the API:

  | Form | Affects | Returns |
  | --- | --- | --- |
  | `create` / `updateFirst` / `deleteFirst` | one record | the record (`Row \| null` for updateFirst/deleteFirst) |
  | `createAll` / `updateAll` / `deleteAll` | every match | the records (`AsyncIterableResult<Row>`) |
  | `createAndCount` / `updateAndCount` / `deleteAndCount` | every match | the number affected |

  `updateFirst()` and `deleteFirst()` change exactly one row even when the filter
  matches several, so `updateOne` / `deleteOne` map straight onto them.
- **Reads return an `AsyncIterableResult`.** It can be awaited to an array or
  streamed with `for await`, but only once. Pagination is `take(n)` / `skip(n)`.
- **Counting uses `aggregate`:** `aggregate((agg) => ({ total: agg.count() }))`.
- **There's no `$transaction`**, only `db.transaction(...)` with a callback.
- **There's no `{ increment: n }` shorthand**, so `incrementOne` reads,
  recomputes and writes inside a transaction. See [Transactions](#transactions).
- **A write needs a filter.** Changing every row is spelled
  `.where(() => all())`.

Useful import paths from `@prisma/orm-postgres`:

| What | Import path |
| --- | --- |
| client factory | `@prisma/orm-postgres/runtime` |
| `and` / `or` / `not` | `@prisma/orm-postgres/orm-client` |
| `AsyncIterableResult` | `@prisma/orm-postgres/components/runtime` |

## Transactions

`transaction` (default `false`) controls `adapter.transaction(cb)`, which
Better Auth and plugins use for multi-step writes.

- **`false`:** Better Auth's own default applies. The callback runs directly
  with no rollback, so a failure halfway through leaves the earlier writes in
  place.
- **`true`:** the callback runs inside a real `db.transaction(...)`, and an
  error rolls back every write made through it.

Separately, `consumeOne` and `incrementOne`, which must read and write
together, always open their own transaction when called on their own,
whatever the setting. Inside an existing transaction they reuse it. A
transaction alone doesn't stop two callers from reading the same row, so the
write decides who wins: `consumeOne` returns the row only to the caller whose
delete removed it, and `incrementOne` writes only while the counter still
holds the value it read, retrying otherwise. `update`
and `delete` don't need one: each is a single statement that changes at most
one row.

Better Auth's transaction callback type doesn't expose `.transaction(...)`,
so plugins can't open nested transactions.

## Joins

With `advanced.database.joins: false` (the default), Better Auth resolves
joins itself with one extra query per joined model **for every row**.

With `joins: true`, when `db.contract` declares a relation on the same
columns as Better Auth's join (and with a matching to-one / to-many shape),
the adapter loads it with `.include(...)`, which Prisma runs in the **same**
SQL statement as the base read, with a to-many `limit` applied per row in
SQL. Generated contracts declare both sides of every reference, including a
one-to-one back-relation for a unique foreign key, so every Better Auth join
on a generated contract takes this path.

Any other join (e.g. a hand-written contract without relations) falls back
to **one** extra query per joined model for all rows at once
(`.where(f => f.to.in([...]))`), grouped in memory, with a to-many `limit`
trimmed in memory. An N-row `findMany` still goes from `1 + N` queries to
`1 + (number of joined models)`. The conformance suite's `joins` tests run
through both paths, and unit tests check each one.

## MongoDB

MongoDB runs through its own code path (`src/mongo-adapter.ts`), because
Prisma 8's MongoDB client differs from the SQL ones: collections sit directly
on `db.orm.<collection>`, filters are MongoDB operators, and there's no
`db.transaction(...)`. `consumeOne` and `incrementOne` use the atomic
`findOneAndDelete` / `findOneAndUpdate` instead, and joins run as one `$in`
query per joined model. See [Databases](databases.md#mongodb) for what that
means for users.

## Dates and `Temporal`

A `DateTime` column takes and returns a plain `Date`, which is what Better
Auth uses. A Temporal timestamp column (`TimestamptzTemporal` or
`DateTime(as: temporal)`) takes a `Temporal.Instant` and rejects a
`Date`. The adapter reads each field's codec from `db.contract` and converts
only those fields, using `@js-temporal/polyfill` (or `globalThis.Temporal` if
your app already installed one), so neither Better Auth nor your code ever
sees a `Temporal` value.

A `BigInt` column that Prisma reads as a `bigint` is converted to and from a
`number` the same way. Generated contracts use `BigInt(as: number)`, which
needs no conversion.

## The contract check

Better Auth 1.7.3 and later let an adapter check its schema. This one compares
`db.contract` with the models and fields your Better Auth configuration needs,
and reports everything that can't work in one message: a missing model or
field, an optional field your contract makes required, a required field Better
Auth never writes, or a type that can't hold the value. It never reports a type
it doesn't recognize.

`npx auth check` (Better Auth 1.7.6 or later) prints the message, and so does
the first request. Set `advanced.database.validateSchema: false` to skip the
check on requests. It compares against the contract you last emitted, not
against the database.

## UUID ids

With `advanced.database.generateId: "uuid"` on PostgreSQL, the adapter
declares `supportsUUIDs: true`, like Better Auth's official Kysely, Drizzle
and Prisma adapters. Better Auth then leaves the id to the ORM:

- The contract generates a UUIDv7 on create: `String @id @onCreate(uuid(7))`
  in PSL, `field.column(type.UuidString()).id().onCreate(gen.uuid(7))` in
  TypeScript (a `char(36)` column instead of `text`).
- Ids are generated by the Prisma runtime before the insert, not by a
  database function, so there's no minimum PostgreSQL version.
- v7 ids are time-ordered, which keeps indexes efficient on insert-heavy
  tables.
- The id column is `character(36)`; foreign keys stay `text`, which
  PostgreSQL accepts for both constraints and lookups.

If you write your own contract with a different default
(`gen_random_uuid()`, for example), that default is used instead.
`supportsUUIDs` only tells Better Auth not to generate the id itself.

On SQLite, MySQL, MariaDB and MongoDB, Better Auth keeps generating ids in
application code.

## String matching

`%` and `_` in user input are always matched literally, including in each
value of a case-insensitive `in` / `not_in`.

| Database | Case-insensitive | Case-sensitive |
| --- | --- | --- |
| PostgreSQL | `ILIKE` | `LIKE` / `=` |
| SQLite | `LIKE … ESCAPE '\'` (ASCII letters only) | `GLOB` |
| MySQL / MariaDB | `LOWER(x) LIKE LOWER(pattern)` | compared `AS BINARY`, so the column's collation can't make it case-insensitive |
| MongoDB | regular expression with the `i` flag | regular expression |

## Row-level security

Better Auth's tables can live in a contract that uses RLS, policies, roles,
native enums, extensions, full-text indexes and many-to-many junctions on
your own models; `generate` merges around them and the adapter never touches
them (`src/coexistence.integration.test.ts`).

Enabling RLS on Better Auth's own tables is different. Better Auth looks
users up by email, creates them at sign-up and resolves sessions before any
per-request context exists, so a policy such as
`USING (id = current_setting('app.user_id', true))` hides every row from it.
Connected as a role that RLS applies to (not the table owner, no
`BYPASSRLS`):

- `create` throws a `BetterAuthError`
  (`[prisma8] create on model "user" failed: new row violates row-level security policy for table "user"`)
  whose `cause` is the ORM's `SqlQueryError` with `sqlState: "42501"`.
- `findOne` returns `null`, `findMany` returns `[]` and `count` returns `0`,
  so sign-in fails as if the user didn't exist.
- `update` returns `null` and `delete` resolves, but neither changes the row.
- A join onto the table returns the parent with the joined model `null`.

Only the insert fails loudly; everything else is silent. To fix it, do one
of these:

- Run Better Auth on its own `prisma8Adapter` client, connected as a role
  that bypasses RLS (the table owner without `FORCE ROW LEVEL SECURITY`, or a
  role with `BYPASSRLS`), and keep your RLS-scoped role for app queries.
- Add a permissive policy for the role Better Auth connects as, for example
  `CREATE POLICY better_auth_all ON "user" FOR ALL TO auth_role USING (true) WITH CHECK (true)`.
  Permissive policies are OR-ed, so other roles stay restricted. A
  `RESTRICTIVE` policy that applies to that role is AND-ed with every other
  policy, so it has to exclude the auth role instead.

Either way the role still needs ordinary `GRANT`s on the tables. Without
them Postgres reports `permission denied` (also `42501`) for every operation,
not just inserts.
