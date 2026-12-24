# Databases

The adapter works the same way on every database: pass your Prisma 8 `db`
client and the matching `provider`. This page covers what to install and what
differs on each one.

| Database | `provider` | Prisma package | Versions |
| --- | --- | --- | --- |
| [PostgreSQL](#postgresql) | `"postgresql"` | `@prisma/orm-postgres` | 15 or later |
| [SQLite](#sqlite) | `"sqlite"` | `@prisma/orm-sqlite` | 3.38 or later |
| [MySQL](#mysql-and-mariadb) | `"mysql"` | `@prisma/orm-mysql` | 8.4 or later |
| [MariaDB](#mysql-and-mariadb) | `"mariadb"` | `@prisma/orm-mariadb` | 10.11 or later |
| [MongoDB](#mongodb) | `"mongodb"` | `@prisma/orm-mongo` | any supported by Prisma 8 |

Prisma's PostgreSQL package is Generally Available. The other four are Early
Access (`8.0.1-ea.0`): install the version npm offers and expect that a later
Prisma release may change them.

> **Not on PostgreSQL?** Also install `@prisma/orm-postgres`. The adapter
> imports a few database-independent query helpers from it, so it's needed on
> every database. npm and pnpm install it automatically as a peer dependency;
> install it yourself if your package manager doesn't.

## PostgreSQL

```bash
npm install better-auth better-auth-adapter-prisma8
```

```ts
// src/prisma/db.ts (created by `prisma orm init`)
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract } from "./contract.d";
import contractJson from "./contract.json" with { type: "json" };

export const db = postgres({
  contract: contractFromJson<Contract>(contractJson),
  url: process.env.DATABASE_URL!,
});
```

```ts
// src/auth.ts
export const auth = betterAuth({
  database: prisma8Adapter(db, { provider: "postgresql", transaction: true }),
});
```

- **Another schema:** to keep the auth tables out of `public`, set
  `schema: "auth"`. `generate` then writes them in a `namespace auth { … }`
  block, and the adapter reads them from `db.orm.auth`.
- **UUID ids:** with `advanced.database.generateId: "uuid"`, Prisma creates a
  time-ordered UUIDv7 for each new row. No database extension is needed.
- **Enum fields** (for example the admin plugin's `role`) become text enums:
  a `text` column plus a check that the value is one of the allowed strings.

## SQLite

```bash
npm install better-auth better-auth-adapter-prisma8 @prisma/orm-postgres
```

```ts
// src/prisma/db.ts
import sqlite from "@prisma/orm-sqlite/runtime";
import { contractFromJson } from "@prisma/orm-sqlite/static";
import type { Contract } from "./contract.d";
import contractJson from "./contract.json" with { type: "json" };

export const db = sqlite({
  contract: contractFromJson<Contract>(contractJson),
  path: "app.db",
});
```

```ts
export const auth = betterAuth({
  database: prisma8Adapter(db, { provider: "sqlite", transaction: true }),
});
```

- **Case-insensitive matching is ASCII-only.** SQLite's `LIKE` folds `A`–`Z`
  only, so `É` and `é` don't match each other.
- **Array fields** (`string[]`, `number[]`) are stored as JSON text.
- **Enum fields** are plain `String` columns.

## MySQL and MariaDB

```bash
npm install better-auth better-auth-adapter-prisma8 @prisma/orm-postgres
```

```ts
// src/prisma/db.ts. For MariaDB, use @prisma/orm-mariadb and `mariadb`.
import mysql from "@prisma/orm-mysql/runtime";
import { contractFromJson } from "@prisma/orm-mysql/static";
import type { Contract } from "./contract.d";
import contractJson from "./contract.json" with { type: "json" };

export const db = mysql({
  contract: contractFromJson<Contract>(contractJson),
  url: process.env.DATABASE_URL!,
});
```

```ts
export const auth = betterAuth({
  database: prisma8Adapter(db, { provider: "mysql", transaction: true }), // or "mariadb"
});
```

- **String columns:** a string that is a key, indexed, sorted on or has a
  default is `varchar(191)` so it can be indexed; any other string is `TEXT`.
- **Case-sensitive comparisons are exact** even though MySQL's default
  collations ignore case: when Better Auth asks for a case-sensitive match,
  `ABC` never matches `abc`.
- **Array fields** are stored as JSON text, and **enum fields** are `String`.

## MongoDB

```bash
npm install better-auth better-auth-adapter-prisma8 @prisma/orm-postgres
```

```ts
// src/prisma/db.ts
import mongo from "@prisma/orm-mongo/runtime";
import { contractFromJson } from "@prisma/orm-mongo/static";
import type { Contract } from "./contract.d";
import contractJson from "./contract.json" with { type: "json" };

export const db = mongo({
  contract: contractFromJson<Contract>(contractJson),
  url: process.env.DATABASE_URL!,
});
```

```ts
export const auth = betterAuth({
  database: prisma8Adapter(db, { provider: "mongodb" }), // no `transaction` option
});
```

After `npx auth generate`, run `npx prisma contract emit` and then
`npx prisma db init` (or `db update` on a database that's already initialized).

- **No transactions.** Prisma 8's MongoDB client has none, so
  `transaction: true` throws. Operations that must be atomic (using up a
  verification token, incrementing a counter) use MongoDB's single-document
  `findOneAndDelete` / `findOneAndUpdate`, which are safe without one.
- **Ids** are `ObjectId`s stored in `_id`, as in Better Auth's own MongoDB
  adapter. With `generateId: "uuid"` or a custom id function they're strings.
  Numeric ids (`generateId: "serial"`) aren't supported.
- **No foreign keys, so nothing cascades.** When a user is deleted, Better
  Auth deletes their sessions and accounts itself, but rows from plugins that
  point at the user stay behind.
- **Collections are named after Better Auth's tables** (`user`, `session`, …).
  The adapter looks them up as `db.orm.<collection>`, so keep the `@@map` that
  `generate` writes.
- **Joins** run as one extra query per joined model, not a `$lookup`.
- **`count`** fetches the matching ids and counts them, because Prisma's
  MongoDB client has no count yet. Avoid counting very large result sets.
- **Unique indexes aren't sparse.** Two documents that both leave a unique
  optional field empty conflict, the same as in Better Auth's own MongoDB
  adapter.
- **TypeScript contracts aren't merged automatically.** When `generate`
  finds a `contract.ts` that's missing models, it prints the code to paste in.
