# Upgrading

## From 0.7 to 0.8

0.8 supports the official Prisma 8 release (8.0.1) and no longer works with the
release candidates. Your Better Auth configuration doesn't change. It also
fixes a security bug, so upgrade even if everything works today: on SQL
databases, a one-time token could be used more than once by requests sent at
the same moment.

### 1. Upgrade Prisma

Follow Prisma's upgrade guides from your release candidate to 8.0, in
`node_modules/@prisma/orm-postgres/skills/prisma-8/upgrading/app/upgrades/`.
They cover the whole project, including steps to run on each existing database
**before** you upgrade. PostgreSQL must be 15 or later, and Node.js 22.18 or
later (or 24.11 or later).

### 2. Update the adapter

```bash
npm install better-auth-adapter-prisma8@latest
```

### 3. State the capabilities in your contract

`generate` doesn't touch this in an existing contract. In PSL, after the
`// use prisma-8` line:

```prisma
capabilities {
  +postgres15
  +postgresDriver
}
```

In TypeScript:

```ts
import { defineContract, postgres15, postgresDriver } from "@prisma/orm-postgres/contract-builder";

defineContract({ requiredCapabilities: [...postgres15, ...postgresDriver] }, /* … */);
```

Use `sqlite3_38` and `sqliteDriver`, `mysql8_4` and `mysqlDriver`, or
`mariadb10_11` and `mariadbDriver` on the other SQL databases. MongoDB needs
none.

### 4. Generate, emit and check

```bash
npx auth generate
npx prisma contract emit
npx auth check
npx prisma migration plan --name adapter_0_8
```

`generate` now also adds plugin **fields** missing from models you already
have, which 0.7 reported as "already up to date". Read the plan before you
apply it.

### What else changed

- The contract is checked against your Better Auth configuration before the
  first request. A contract that was missing something now fails with one clear
  message. See [the contract check](internals.md#the-contract-check).
- New contracts store large numbers as `BigInt(as: number)`. Existing `BigInt`
  fields keep working.

## From 0.6 to 0.7

0.7 adds support for Prisma 8.0.0-rc.25 and for SQLite, MySQL, MariaDB and
MongoDB. Your Better Auth configuration doesn't change. What needs attention
is the Prisma contract that 0.6 generated: Prisma changed its contract syntax
between rc.17 and rc.25, and `prisma contract emit` rejects the old syntax.

### 1. Update the packages

```bash
npm install better-auth-adapter-prisma8@latest
```

Upgrade Prisma 8 to 8.0.0-rc.25 or later (the `@prisma/orm-*` package and the
`prisma` CLI together). Prisma publishes an upgrade guide for each release, in
its [release notes](https://github.com/prisma/orm/releases) and in your
`node_modules/@prisma/orm-postgres/skills/prisma-8/upgrading/app/upgrades/`.
Those guides cover every model in your contract, including the auth models.

Better Auth's CLI moved from `@better-auth/cli` (deprecated) to `auth`: use
`npx auth generate` from now on.

### 2. Update the auth models in your contract

`generate` only adds models that are missing. It never rewrites ones that
exist, so it won't update the auth models for you.

**PSL (`contract.prisma`):**

| 0.6 wrote | Prisma rc.25 needs |
| --- | --- |
| *(nothing)* | `// use prisma-8` as the file's first line |
| `updatedAt DateTime @updatedAt` | `updatedAt DateTime @onCreate(now()) @onUpdate(now())` |
| `id String @id @default(uuid(7))` | `id String @id @onCreate(uuid(7))` |

**TypeScript (`contract.ts`):** Prisma removed field presets such as
`field.text()` and `field.dateTime()` in rc.21. Prisma's rc.20 → rc.21
upgrade guide lists the replacement for each preset, for example
`field.column(type.String())`.

To see exactly what 0.7 writes for your setup, generate a complete contract
into a scratch file and compare it with yours:

```bash
npx auth generate --output prisma/auth-reference.prisma   # or .ts
```

Delete the scratch file when you're done. Don't point `prisma.config.ts` at it.

### 3. Check the migration

```bash
npx prisma contract emit
npx prisma migration plan --name upgrade_auth_models
```

Read the plan before you apply it. The changes in step 2 are syntax only, so
the plan should contain nothing for the auth tables that you didn't expect.

### New in 0.7 for newly generated models

These only apply to models `generate` adds from now on. Existing models keep
what they have, which keeps working.

- On PostgreSQL, JSON fields are `jsonb` and enum fields are text enums with
  a check on the allowed values.
- A unique foreign key gets a one-to-one relation instead of a list.
- New `idGenerator` option and support for non-`public` schemas. See
  [Options](../README.md#options).

## Upgrading Prisma 8 itself

The adapter reads each field's type from your client's contract when it
runs, so a new Prisma release usually needs no change here. If
`prisma contract emit` starts rejecting the auth models after a Prisma
upgrade, follow Prisma's upgrade guide for that release, and check
[Troubleshooting](troubleshooting.md).
