---
"better-auth-adapter-prisma8": minor
---

Support the official Prisma 8 release (8.0.1), fix a race in one-time tokens, and generate missing fields. Prisma 8 release candidates are no longer supported. See [Upgrading from 0.7 to 0.8](https://github.com/lamberto15/better-auth-adapter-prisma8/blob/main/docs/upgrading.md#from-07-to-08).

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
