---
"better-auth-adapter-prisma8": minor
---

Support Prisma 8.0.0-rc.25. The minimum `@prisma/orm-postgres` is now 8.0.0-rc.21.

- `generate` writes PSL that current Prisma accepts. The file starts with `// use prisma-8`, `onUpdate` dates use `@onCreate(now()) @onUpdate(now())` instead of `@updatedAt`, and UUID ids use `@onCreate(uuid(7))` instead of `@default(uuid(7))`. Before this release, `prisma contract emit` rejected freshly generated PSL.
- `generate` writes TypeScript contracts with `field.column(type.X())`, because Prisma removed field presets such as `field.text()`. Merging into an existing `contract.ts` adds `type` and `gen` to the factory's parameters when the new models need them.
- Dates work with both kinds of date column. `DateTime` now stores a JS `Date`, and Temporal columns (`TimestamptzTemporal`, or contracts emitted before rc.22) still get a `Temporal.Instant`. The adapter reads each field's codec from `db.contract`.
