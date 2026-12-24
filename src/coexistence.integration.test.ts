import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAuthTables } from "better-auth/db";
import { admin, twoFactor } from "better-auth/plugins";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrisma8Schema } from "./schema-generator";

/**
 * "Works alongside": a user's contract that already uses the Prisma 8
 * features Better Auth never touches — an explicit many-to-many junction,
 * row-level security (`@@rls` + a policy + a role), a full-text index, a
 * native Postgres enum, a domain enum, a Postgres extension and an
 * extension-provided column type (`citext`, via `Raw(...)`, which needs no
 * extra package) — must come out of `generate`'s merge with every one of
 * those constructs byte-for-byte intact and Better Auth's models added.
 *
 * Then the real `prisma contract emit` runs on the merged file, which is the
 * only check that the result is a valid contract and not just plausible text.
 */

const tables = getAuthTables({});
/** Adds fields to `User` and `Session`, and a model with a relation to `User`. */
const pluginTables = getAuthTables({ plugins: [twoFactor(), admin()] });
const BETTER_AUTH_MODELS = ["User", "Session", "Account", "Verification"];

const USER_PSL = `// use prisma-8
// The user's own app models, written before Better Auth was added.

capabilities {
  +postgres18
  +postgresDriver
}

extension citext {
}

native_enum Mood {
  happy = "happy"
  sad   = "sad"
  @@map("mood")
}

enum Visibility {
  @@type("pg/text@1")
  public  = "public"
  private = "private"
}

model Post {
  id         String           @id
  title      String
  body       String
  mood       pg.enum(Mood)
  visibility Visibility
  slug       Raw(sql\`citext\`)
  postTags   PostTag[]

  @@fullTextIndex([[title], body], name: "post_search")
  @@rls
  @@map("post")
}

model Tag {
  id       String    @id
  name     String
  postTags PostTag[]

  @@map("tag")
}

model PostTag {
  postId String
  tagId  String
  post   Post   @relation(fields: [postId], references: [id], onDelete: Cascade)
  tag    Tag    @relation(fields: [tagId], references: [id], onDelete: Cascade)

  @@id([postId, tagId])
  @@map("post_tag")
}

policy_select post_read_public {
  target = Post
  roles  = [app_reader]
  using  = sql\`visibility = 'public'\`
}
`;

const USER_TS = `import {
	defineContract,
	extension,
	field,
	fullTextIndex,
	model,
	nativeEnum,
	pg,
	policySelect,
	postgres18,
	postgresDriver,
	rel,
	rlsEnabled,
	role,
	sql,
	type,
} from "@prisma/orm-postgres/contract-builder";

// The user's own app models, written before Better Auth was added.
const Mood = nativeEnum("Mood", "happy", "sad").map("mood");
const appReader = role("app_reader");

const Post = model("Post", {
	fields: {
		id: field.column(type.String()).id(),
		title: field.column(type.String()),
		body: field.column(type.String()),
		mood: field.column(pg.enum(Mood)),
		slug: field.column(type.Raw(sql\`citext\`)),
	},
}).sql(({ cols }) => ({
	table: "post",
	indexes: [fullTextIndex([[cols.title], cols.body], { name: "post_search" })],
}));

const Tag = model("Tag", {
	fields: {
		id: field.column(type.String()).id(),
		name: field.column(type.String()),
	},
}).sql({ table: "tag" });

const PostTag = model("PostTag", {
	fields: {
		postId: field.column(type.String()),
		tagId: field.column(type.String()),
	},
	id: ["postId", "tagId"],
}).sql(({ cols, constraints }) => ({
	table: "post_tag",
	foreignKeys: [
		constraints.foreignKey(cols.postId, Post.refs.id, { onDelete: "cascade" }),
		constraints.foreignKey(cols.tagId, Tag.refs.id, { onDelete: "cascade" }),
	],
}));

export const contract = defineContract(
	{
		requiredCapabilities: [...postgres18, ...postgresDriver],
		entities: [
			extension("citext"),
			appReader,
			rlsEnabled(Post),
			policySelect(Post, {
				name: "post_read_public",
				roles: [appReader],
				using: sql\`true\`,
			}),
		],
	},
	({ field, model, rel, type }) => {
		return {
			models: {
				Post: Post.relations({ postTags: rel.hasMany(PostTag, { by: "postId" }) }),
				Tag: Tag.relations({ postTags: rel.hasMany(PostTag, { by: "tagId" }) }),
				PostTag: PostTag.relations({
					post: rel.belongsTo(Post, { from: "postId", to: "id" }),
					tag: rel.belongsTo(Tag, { from: "tagId", to: "id" }),
				}),
			},
		};
	},
);
`;

/** `prisma contract emit` in a throwaway project that resolves the repo's own packages. */
function emit(file: string, code: string) {
	// Not under node_modules: Node refuses to strip types from a `contract.ts`
	// there. A linked node_modules resolves `prisma/config` and the façade.
	const directory = mkdtempSync(join(tmpdir(), "prisma8-coexistence-"));
	directories.push(directory);
	symlinkSync(join(process.cwd(), "node_modules"), join(directory, "node_modules"), "dir");
	writeFileSync(join(directory, file), code, "utf8");
	writeFileSync(
		join(directory, "prisma.config.ts"),
		[
			'import { definePrismaConfig } from "prisma/config";',
			'import { defineConfig as ormConfig } from "@prisma/orm-postgres/config";',
			`export default definePrismaConfig({ orm: ormConfig({ contract: "./${file}" }) });`,
			"",
		].join("\n"),
		"utf8",
	);
	prisma(directory, ["contract", "emit"]);
	return {
		directory,
		contract: JSON.parse(readFileSync(join(directory, "contract.json"), "utf8")) as Record<string, any>,
	};
}

/** Runs the real `prisma` CLI in `directory`, surfacing its output on failure. */
function prisma(directory: string, args: string[]) {
	try {
		execFileSync(join(process.cwd(), "node_modules", ".bin", "prisma"), args, {
			cwd: directory,
			stdio: "pipe",
			encoding: "utf8",
			env: { ...process.env, DO_NOT_TRACK: "1" },
		});
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string };
		throw new Error(`prisma ${args.slice(0, 2).join(" ")} failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
	}
}

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

describe("generate merges Better Auth into a contract using advanced Prisma 8 features", () => {
	it("the user's PSL and TS contracts are valid on their own", () => {
		// Guards the fixtures: if these stop emitting, the merge assertions
		// below would prove nothing.
		emit("contract.prisma", USER_PSL);
		emit("contract.ts", USER_TS);
	}, 60_000);

	it("PSL: appends Better Auth's models, leaves every user construct byte-for-byte, and emits", async () => {
		const result = await createPrisma8Schema({
			tables,
			provider: "postgresql",
			file: "contract.prisma",
			existingSchema: USER_PSL,
		});

		expect(result.overwrite).toBe(true);
		// The user's whole file is the untouched prefix of the merged file.
		expect(result.code.startsWith(USER_PSL.trimEnd())).toBe(true);
		const added = result.code.slice(USER_PSL.trimEnd().length);
		for (const name of BETTER_AUTH_MODELS) expect(added).toMatch(new RegExp(`^model ${name} \\{`, "m"));
		// Nothing of the user's leaks into, or is duplicated by, the appended part.
		expect(added).not.toMatch(/model (Post|Tag|PostTag) |policy_|native_enum|extension |@@rls/);

		const { contract } = emit("contract.prisma", result.code);
		assertEmitted(contract);

		// Idempotent: a second generate over the merged file finds nothing missing.
		const again = await createPrisma8Schema({
			tables,
			provider: "postgresql",
			file: "contract.prisma",
			existingSchema: result.code,
		});
		expect(again.code).toBe("");

		// Enabling plugins later edits models in the middle of the file, still
		// without touching anything the user wrote.
		const extended = await createPrisma8Schema({
			tables: pluginTables,
			provider: "postgresql",
			file: "contract.prisma",
			existingSchema: result.code,
		});
		expect(extended.code!.startsWith(USER_PSL.trimEnd())).toBe(true);
		assertPluginsEmitted(emit("contract.prisma", extended.code!).contract);
	}, 60_000);

	it("TS: splices Better Auth's models in, leaves every user construct byte-for-byte, and emits", async () => {
		const result = await createPrisma8Schema({
			tables,
			provider: "postgresql",
			file: "contract.ts",
			existingSchema: USER_TS,
		});

		expect(result.overwrite).toBe(true);
		// Everything above the factory body — imports, the enum, role and
		// model consts, and the scaffold's whole `entities` list — is untouched.
		const factoryStart = USER_TS.indexOf("({ field, model, rel, type }) => {");
		expect(result.code.startsWith(USER_TS.slice(0, factoryStart))).toBe(true);
		// So are the user's model-map entries.
		for (const entry of [
			'Post: Post.relations({ postTags: rel.hasMany(PostTag, { by: "postId" }) }),',
			'Tag: Tag.relations({ postTags: rel.hasMany(PostTag, { by: "tagId" }) }),',
			'post: rel.belongsTo(Post, { from: "postId", to: "id" }),',
		]) {
			expect(result.code).toContain(entry);
		}
		for (const name of BETTER_AUTH_MODELS) {
			expect(result.code).toMatch(new RegExp(`const ${name} = model\\("${name}"`));
		}

		// The capabilities are the user's decision, and stay as written.
		expect(result.code).not.toContain("postgres15");

		const { contract } = emit("contract.ts", result.code);
		assertEmitted(contract);

		// Enabling plugins later edits the generated models, still without
		// touching anything the user wrote.
		const extended = await createPrisma8Schema({
			tables: pluginTables,
			provider: "postgresql",
			file: "contract.ts",
			existingSchema: result.code,
		});
		expect(extended.code!.startsWith(USER_TS.slice(0, factoryStart))).toBe(true);
		assertPluginsEmitted(emit("contract.ts", extended.code!).contract);

		// Idempotent: a further generate finds nothing missing.
		const again = await createPrisma8Schema({
			tables: pluginTables,
			provider: "postgresql",
			file: "contract.ts",
			existingSchema: extended.code,
		});
		expect(again.code).toBe("");
	}, 60_000);
});

/** The plugins' fields, model and back-relation are there, next to everything else. */
function assertPluginsEmitted(contract: Record<string, any>) {
	assertEmitted(contract);
	const { table } = contract["storage"].namespaces.public.entries;
	expect(Object.keys(table.user.columns)).toEqual(expect.arrayContaining(["twoFactorEnabled", "role", "banned"]));
	expect(Object.keys(table.session.columns)).toContain("impersonatedBy");
	expect(table).toHaveProperty("twoFactor");
	expect(contract["domain"].namespaces.public.models.User.relations).toHaveProperty("twoFactors");
}

/** The emitted contract holds both the user's constructs and Better Auth's tables. */
function assertEmitted(contract: Record<string, any>) {
	const json = JSON.stringify(contract);
	for (const table of ["user", "session", "account", "verification", "post", "tag", "post_tag"]) {
		expect(json).toContain(`"${table}"`);
	}
	expect(json).toContain('"fullText"');
	expect(json).toContain("post_read_public");
	expect(json).toContain("app_reader");
	expect(json).toContain("citext");
	expect(json).toContain('"mood"');
}

/**
 * Live half, opt-in via `LIVE_PG_URL` like the official suite: the merged PSL
 * contract above is emitted, applied to a fresh database with the real
 * `prisma db init` (so the RLS policy, native enum, `citext` extension,
 * full-text index and junction table all exist for real), and Better Auth's
 * adapter runs against it. Needs a role allowed to create databases and roles
 * (a local `postgres` superuser).
 */
const LIVE_PG_URL = process.env["LIVE_PG_URL"];

describe.skipIf(!LIVE_PG_URL)("live: Better Auth next to the user's advanced models", () => {
	const suffix = `${process.pid}_${Date.now()}`;
	const databaseName = `coexist_${suffix}`;
	const authRole = `auth_rls_${suffix}`;
	const urlFor = (user?: string) => {
		const url = new URL(LIVE_PG_URL!);
		url.pathname = `/${databaseName}`;
		if (user) {
			url.username = user;
			url.password = "";
		}
		return url.toString();
	};

	let server: any; // on LIVE_PG_URL: create/drop the database and roles
	let owner: any; // on the fresh database, as the table owner
	const clients: any[] = [];
	let contract: unknown;

	async function adapterFor(url: string) {
		const { default: postgres } = await import("@prisma/orm-postgres/runtime");
		const { prisma8Adapter } = await import("./prisma8-adapter");
		const db = postgres({ contract: contract as any, url });
		clients.push(db);
		return prisma8Adapter(db as any, { provider: "postgresql" })({}) as any;
	}

	beforeAll(async () => {
		const { Temporal } = await import("@js-temporal/polyfill");
		(globalThis as any).Temporal ??= Temporal;
		const { Client } = await import("pg");
		const { contractFromJson } = await import("@prisma/orm-postgres/static");

		server = new Client({ connectionString: LIVE_PG_URL });
		await server.connect();
		await server.query(`CREATE DATABASE "${databaseName}"`);
		// The policy's role must exist before `db init` creates the policy. Left in
		// place afterwards: it is cluster-wide and may predate this test.
		await server.query(
			`DO $$ BEGIN CREATE ROLE app_reader NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
		);

		const merged = await createPrisma8Schema({
			tables,
			provider: "postgresql",
			file: "contract.prisma",
			existingSchema: USER_PSL,
		});
		const { directory, contract: json } = emit("contract.prisma", merged.code);
		prisma(directory, ["db", "init", "--db", urlFor()]);
		contract = contractFromJson(json as any);

		owner = new Client({ connectionString: urlFor() });
		await owner.connect();
	}, 120_000);

	afterAll(async () => {
		for (const db of clients) await db.runtime().close();
		await owner?.end();
		await server?.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
		await server?.query(`DROP ROLE IF EXISTS "${authRole}"`);
		await server?.end();
	});

	it("db init created the user's advanced constructs next to Better Auth's tables", async () => {
		const { rows } = await owner.query(`
			SELECT
				(SELECT relrowsecurity FROM pg_class WHERE relname = 'post') AS post_rls,
				(SELECT count(*)::int FROM pg_policies WHERE tablename = 'post') AS post_policies,
				(SELECT count(*)::int FROM pg_type WHERE typname = 'mood' AND typtype = 'e') AS mood_enum,
				(SELECT count(*)::int FROM pg_extension WHERE extname = 'citext') AS citext,
				(SELECT count(*)::int FROM pg_indexes WHERE tablename = 'post' AND indexdef ILIKE '%to_tsvector%') AS fts_indexes,
				(SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public'
					AND tablename IN ('user', 'session', 'account', 'verification', 'post', 'tag', 'post_tag')) AS tables
		`);
		expect(rows[0]).toEqual({
			post_rls: true,
			post_policies: 1,
			mood_enum: 1,
			citext: 1,
			fts_indexes: 1,
			tables: 7,
		});
	});

	it("create / find / join / update / delete on user and session all work", async () => {
		await owner.query(`
			INSERT INTO post (id, title, body, mood, visibility, slug) VALUES ('p1', 'Hello', 'full text body', 'happy', 'public', 'Hello-World');
			INSERT INTO tag (id, name) VALUES ('t1', 'news');
			INSERT INTO post_tag ("postId", "tagId") VALUES ('p1', 't1');
		`);

		const adapter = await adapterFor(urlFor());
		const now = new Date();
		const user = await adapter.create({
			model: "user",
			data: { name: "Ada", email: "ada@example.com", emailVerified: false, createdAt: now, updatedAt: now },
		});
		const session = await adapter.create({
			model: "session",
			data: { token: "tok-1", userId: user.id, expiresAt: new Date(Date.now() + 60_000), createdAt: now, updatedAt: now },
		});

		expect(await adapter.findOne({ model: "user", where: [{ field: "email", value: "ada@example.com" }] })).toMatchObject({ id: user.id });
		const joined = await adapter.findOne({
			model: "session",
			where: [{ field: "token", value: "tok-1" }],
			join: { user: true },
		});
		expect(joined).toMatchObject({ id: session.id, user: { id: user.id, email: "ada@example.com" } });

		expect(
			await adapter.update({ model: "user", where: [{ field: "id", value: user.id }], update: { name: "Ada L." } }),
		).toMatchObject({ name: "Ada L." });

		await adapter.delete({ model: "session", where: [{ field: "id", value: session.id }] });
		await adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] });
		expect(await adapter.count({ model: "user" })).toBe(0);
		expect(await adapter.count({ model: "session" })).toBe(0);

		// The user's own rows (citext, native enum, junction) are untouched.
		const { rows } = await owner.query(
			`SELECT p.mood, p.slug = 'hello-world' AS citext_match, count(pt.*)::int AS tags
			 FROM post p JOIN post_tag pt ON pt."postId" = p.id GROUP BY p.id`,
		);
		expect(rows).toEqual([{ mood: "happy", citext_match: true, tags: 1 }]);
	});

	/**
	 * Row-level security on Better Auth's own `user` table. A typical app
	 * policy scopes rows to the signed-in user via a request setting, but
	 * Better Auth's queries (sign-up, sign-in by email, session lookups) run
	 * before — and outside — any such context.
	 */
	describe("RLS enabled on the auth `user` table", () => {
		let rls: any;
		const hiddenId = "u-hidden";

		beforeAll(async () => {
			await owner.query(`CREATE ROLE "${authRole}" LOGIN`);
			// Grants, not policies, decide table access: give the role full
			// privileges everywhere (incl. the contract marker's schema) so only
			// RLS is in play.
			const { rows: schemas } = await owner.query(
				`SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'`,
			);
			for (const { nspname } of schemas) {
				await owner.query(`GRANT USAGE ON SCHEMA "${nspname}" TO "${authRole}"`);
				await owner.query(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${nspname}" TO "${authRole}"`,
				);
			}
			await owner.query(`
				ALTER TABLE "user" ENABLE ROW LEVEL SECURITY;
				CREATE POLICY user_self ON "user" FOR ALL TO "${authRole}"
					USING (id = current_setting('app.user_id', true))
					WITH CHECK (id = current_setting('app.user_id', true));
				INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
					VALUES ('${hiddenId}', 'Hidden', 'hidden@example.com', false, now(), now());
				INSERT INTO session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
					VALUES ('s-hidden', 'tok-hidden', '${hiddenId}', now() + interval '1 hour', now(), now());
			`);
			rls = await adapterFor(urlFor(authRole));
		});

		const ownerSees = async () =>
			(await owner.query(`SELECT name FROM "user" WHERE id = $1`, [hiddenId])).rows[0]?.name;

		const newUser = (email: string) => {
			const now = new Date();
			return { name: "New", email, emailVerified: false, createdAt: now, updatedAt: now };
		};
		const findHidden = () =>
			rls.findOne({ model: "user", where: [{ field: "email", value: "hidden@example.com" }] });

		it("as a non-owner role: inserts throw 42501, everything else silently sees no rows", async () => {
			// The only operation that fails loudly: Postgres rejects the row
			// against the policy's WITH CHECK, and the adapter wraps the ORM's
			// SqlQueryError (sqlState 42501) in a BetterAuthError.
			const error = await rls
				.create({ model: "user", data: newUser("new@example.com") })
				.catch((caught: unknown) => caught);
			expect(error).toMatchObject({
				name: "BetterAuthError",
				message: '[prisma8] create on model "user" failed: new row violates row-level security policy for table "user"',
				cause: { kind: "sql_query", sqlState: "42501" },
			});

			// Reads, updates and deletes don't fail — they match zero rows, so
			// sign-in reports "user not found" and the user's row is never touched.
			expect(await findHidden()).toBeNull();
			expect(await rls.findMany({ model: "user" })).toEqual([]);
			expect(await rls.count({ model: "user" })).toBe(0);
			expect(
				await rls.update({ model: "user", where: [{ field: "id", value: hiddenId }], update: { name: "Changed" } }),
			).toBeNull();
			await rls.delete({ model: "user", where: [{ field: "id", value: hiddenId }] });
			expect(await ownerSees()).toBe("Hidden");

			// Tables without RLS are unaffected, but a join onto `user` comes back
			// empty: the session resolves with `user: null`.
			expect(
				await rls.findOne({ model: "session", where: [{ field: "token", value: "tok-hidden" }], join: { user: true } }),
			).toMatchObject({ id: "s-hidden", userId: hiddenId, user: null });
		});

		it("fix 1: a permissive policy for the auth role restores every operation", async () => {
			// Permissive policies are OR-ed, so this widens only `authRole`'s view.
			await owner.query(
				`CREATE POLICY better_auth_all ON "user" FOR ALL TO "${authRole}" USING (true) WITH CHECK (true)`,
			);
			try {
				expect(await findHidden()).toMatchObject({ id: hiddenId });
				const created = await rls.create({ model: "user", data: newUser("fix1@example.com") });
				expect(
					await rls.update({ model: "user", where: [{ field: "id", value: created.id }], update: { name: "Fixed" } }),
				).toMatchObject({ name: "Fixed" });
				await rls.delete({ model: "user", where: [{ field: "id", value: created.id }] });
				expect(await rls.count({ model: "user" })).toBe(1);
			} finally {
				await owner.query(`DROP POLICY better_auth_all ON "user"`);
			}
			expect(await findHidden()).toBeNull();
		});

		it("fix 2: running auth queries as a role with BYPASSRLS restores every operation", async () => {
			await server.query(`ALTER ROLE "${authRole}" BYPASSRLS`);
			// BYPASSRLS is read at connection start, so use a fresh client.
			const bypass = await adapterFor(urlFor(authRole));
			try {
				expect(
					await bypass.findOne({ model: "user", where: [{ field: "email", value: "hidden@example.com" }] }),
				).toMatchObject({ id: hiddenId });
				const created = await bypass.create({ model: "user", data: newUser("fix2@example.com") });
				await bypass.delete({ model: "user", where: [{ field: "id", value: created.id }] });
				expect(await bypass.count({ model: "user" })).toBe(1);
			} finally {
				await server.query(`ALTER ROLE "${authRole}" NOBYPASSRLS`);
			}
		});
	});
});
