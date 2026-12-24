# Contract generation

How `npx auth generate` (Better Auth's CLI) produces a Prisma 8 contract with this adapter,
and what happens when you run it again. For the quick version, see the
[README](../README.md#3-add-the-auth-models-to-your-contract).

## What gets generated

The contract covers Better Auth's core models plus every table your enabled
plugins contribute. It includes relations, `@@unique` / `@@index` (including
compound indexes), `@map` / `@@map`, and `onDelete` actions taken from Better
Auth's own schema.

It deliberately contains **no `datasource` or `generator` block**. In Prisma 8
those live in `prisma.config.ts`.

## Where it's written

A Prisma 8 project declares one contract source in `prisma.config.ts`, and the
generator writes to that path. A contract at `./db/schema/contract.ts` is
updated in place, not duplicated into `prisma/contract.prisma`.

The path is resolved in this order:

1. `--output`, if you passed one
2. the `contract:` path in `prisma.config.{ts,mts,cts,js,mjs,cjs}`
3. an existing contract file in the conventional locations
4. `prisma/contract.prisma` (what `create-prisma` scaffolds)

`prisma.config.ts` is parsed, never executed: the path must be a plain string
literal. A computed value (`path.join(...)`, a template with `${}`) can't be
resolved, so resolution moves on to the next step.

## PSL or TypeScript

The file extension picks the authoring mode:

| Contract | Mode | Emitted |
| --- | --- | --- |
| `contract.prisma` | PSL | `model User { … }` |
| `contract.ts` / `.mts` / `.cts` | TypeScript builder | `defineContract({}, ({ field, model, type, gen, rel }) => …)` |

Both produce the same `contract.json`, so migrations and queries behave
identically. The TypeScript output uses typed model tokens for relations
(`rel.belongsTo(UserFields, …)`), which avoids Prisma's
`PN_CONTRACT_TYPED_FALLBACK_AVAILABLE` runtime warning for string targets.

## Running `generate` again

Re-running is safe. The Better Auth CLI always overwrites the whole file with
what the adapter returns, so the adapter always returns a **complete** contract:

- **No contract yet:** a complete file is written.
- **PSL contract with missing models or fields:** missing models are added at
  the end, and missing fields (with their relations and indexes) go after the
  last field of the model they belong to. Every line you wrote stays as it was.
- **TypeScript contract with missing models or fields:** the file is parsed (with a
  bundled parser, so it works the same whatever TypeScript version you use)
  and the new code is inserted. Your existing code, comments and
  formatting are left untouched. On MongoDB, `generate` prints the code to
  paste in instead.
- **An edit that isn't safe** (for example a model declared twice, or a
  relation that already uses the name of a field Better Auth needs):
  `generate` changes nothing and prints exactly what to add.
- **Nothing missing:** the CLI prints *"Your schema is already up to date."*
  and changes nothing.

A field counts as present under the same name or the same column, and is never
rewritten. A new required field without a default gets a comment, because
existing rows need a value for it.

If your contract is split over several files, `generate` reads and writes only
the one it was pointed at (`--output`).

The TypeScript merge only runs when it recognizes the file's shape: a single
`defineContract(scaffold, ({ field, model, type, gen, rel }) => { ... })` call with a
block body that ends in `return { models: { ... } }`, where each model is a
`const Name = model("Name", {...})` inside the factory or at the top of the
file (optionally chained with
`.sql(...)` / `.attributes(...)`) and appears in `models` as `Name,` or
`Name: Name.relations({...})`. That's the shape `create-prisma` scaffolds and
the generator itself emits.

If the file has been restructured (destructuring, a spread into `models`,
several `defineContract` calls, an implicit return), `generate` stops with an
error that lists what is missing and the code to paste in by hand. It
never guesses.

## Capabilities

Prisma 8 requires every SQL contract to state what it needs from the database.
A new contract gets the lowest list Prisma supports: `+postgres15`,
`+sqlite3_38`, `+mysql8_4` or `+mariadb10_11`, plus the driver's. Raise it if
your own models need more. If `prisma.config.ts` already sets
`requiredCapabilities`, `generate` leaves the block out of a PSL contract,
because Prisma accepts it in one place only. It never adds or changes the
capabilities of an existing contract.

## Ids

String ids are the default.

- **`advanced.database.generateId: "serial"`** switches ids to
  `Int @id @default(autoincrement())` and retypes the foreign keys to match,
  since Prisma rejects a relation whose key types disagree.
- **`advanced.database.generateId: "uuid"`** (PostgreSQL) generates
  time-ordered UUIDv7 ids: `@onCreate(uuid(7))` in PSL,
  `.onCreate(gen.uuid(7))` in TypeScript. See
  [internals](internals.md#uuid-ids) for details.
- **The adapter's `idGenerator` option** (`"cuid2"`, `"ulid"`, `"nanoid"` or
  `"ksuid"`) has the Prisma ORM mint ids instead of Better Auth:
  `String @id @onCreate(ulid())` in PSL, `.onCreate(gen.ulid())` in
  TypeScript (`cuid(2)` for cuid2). The column stays `text`, not the
  fixed-width `Ulid`/`Cuid2` types, because Better Auth still writes some ids
  itself (such as a 32-character verification id), so foreign keys stay
  `String`. Leave `generateId` unset when using it.

## Plugin relations

The generator reads whatever `getAuthTables(options)` returns, so plugin
tables are included automatically, in any order. Two relation shapes that
plugins commonly use are handled specially:

- **A model that references itself** (nested categories, org trees, threaded
  comments). PSL gets explicit `@relation("Name", ...)` names on both sides,
  which Prisma requires. In TypeScript the model is split into a
  `<Name>Base` + `<Name>` pair so it typechecks.
- **Two foreign keys on one model pointing at the same table** (for example
  an audit log's `actorId` and `subjectId`, both pointing at `user`). PSL gets
  a distinct relation name per foreign key. TypeScript needs nothing extra.

A relation to a model that isn't generated (a disabled plugin, for example)
is left as a comment on the foreign-key column instead of a broken reference.

A foreign key Better Auth marks `unique` is a one-to-one, so the referenced
model gets a single optional back-relation (`profile Profile?` in PSL,
`rel.hasOne(...)` in TypeScript) instead of a list.

## Field types

- **`json`** is a `jsonb` column on PostgreSQL: `Json(storage: jsonb)` in PSL,
  `type.Jsonb()` in TypeScript. (Bare `Json` is a `json` column, which has no
  equality filter, index or unique.)
- **Enum fields** (Better Auth's `Array<LiteralString>`) become a Prisma text
  enum on PostgreSQL: a `text` column holding Better Auth's exact strings, plus
  a CHECK constraint that the value is one of them. A value that isn't a valid
  member name is stored verbatim under a sanitized name
  (`pending_approval = "pending-approval"`). Equality, `in`, `contains` and
  case-insensitive filters work as on any text column. On the other
  databases, and when `generate` adds models to an existing TypeScript
  contract, they stay `String` with a `// one of: …` comment.

## Schema (namespace)

When the adapter's `schema` option is anything other than `public`, the models
go in that PostgreSQL schema: a `namespace auth { … }` block in PSL (enums
stay top-level, as Prisma requires), or `namespaces: ["auth"]` on the scaffold
plus `namespace: "auth"` on each `model(...)` in TypeScript.

## Calling the generator directly

```ts
import {
  createPrisma8Schema,        // picks the mode, returns what the CLI consumes
  generateContractPrisma,     // PSL source
  generateContractTypeScript, // TypeScript-builder source
  discoverContract,           // resolves path + mode from prisma.config.ts
} from "better-auth-adapter-prisma8";
```
