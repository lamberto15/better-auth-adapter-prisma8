import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { BetterAuthPlugin } from "@better-auth/core";
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { betterAuth } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { admin, jwt, organization, twoFactor, username } from "better-auth/plugins";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Prisma8AdapterConfig, prisma8Adapter } from "./prisma8-adapter";
import { type GenerateContractOptions, generateContractPrisma } from "./schema-generator";
import { generateContractTypeScript } from "./typescript-contract-generator";

/**
 * Runs the real `prisma contract emit` (the `prisma` devDependency) over what
 * both generators write for Better Auth's core tables plus plugins, so a
 * spelling Prisma refuses fails here rather than in a user's project. No
 * database is needed.
 */

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, "..");

// No built-in plugin has a json, list or literal-union field, so this one
// covers them, plus a one-to-one (unique) foreign key.
const fixture = {
	id: "fixture",
	schema: {
		profile: {
			fields: {
				userId: {
					type: "string",
					required: true,
					unique: true,
					references: { model: "user", field: "id", onDelete: "cascade" },
				},
				settings: { type: "json", required: false },
				tags: { type: "string[]", required: false },
				scores: { type: "number[]", required: false },
				status: {
					type: ["pending-approval", "active"],
					required: true,
					defaultValue: "pending-approval",
				},
			},
		},
	},
} satisfies BetterAuthPlugin;

const tables = getAuthTables({
	plugins: [
		organization({ teams: { enabled: true } }),
		twoFactor(),
		admin(),
		username(),
		jwt(),
		fixture,
	],
});

type Variant = Partial<GenerateContractOptions>;
const variants: Record<string, Variant> = {
	default: {},
	useNumberId: { useNumberId: true },
	useUUID: { useUUID: true },
	ulid: { idGenerator: "ulid" },
	namespace: { namespace: "auth" },
};

let dir: string;
const contracts: Record<string, { psl: any; ts: any }> = {};

async function emit(name: string, file: string, source: string): Promise<any> {
	const project = join(dir, name);
	await mkdir(project);
	await writeFile(join(project, file), source);
	await writeFile(
		join(project, "prisma.config.ts"),
		[
			'import { definePrismaConfig } from "prisma/config";',
			'import { defineConfig as ormConfig } from "@prisma/orm-postgres/config";',
			`export default definePrismaConfig({ orm: ormConfig({ contract: "./${file}" }) });`,
			"",
		].join("\n"),
	);
	await prisma(name, ["contract", "emit"]);
	return JSON.parse(await readFile(join(project, "contract.json"), "utf8"));
}

/** Runs the local `prisma` binary in one of the temp projects. */
async function prisma(name: string, args: string[]): Promise<void> {
	try {
		await run(join(repo, "node_modules/.bin/prisma"), args, {
			cwd: join(dir, name),
			env: { ...process.env, DO_NOT_TRACK: "1" },
		});
	} catch (error: any) {
		throw new Error(`prisma ${args[0]} ${args[1]} failed for ${name}:\n${error.stdout}\n${error.stderr}`);
	}
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "prisma8-emit-"));
	// The temp project resolves `prisma/config` and `@prisma/orm-postgres` from here.
	await symlink(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
	await Promise.all(
		Object.entries(variants).map(async ([name, variant]) => {
			const options = { tables, provider: "postgresql" as const, ...variant };
			const [psl, ts] = await Promise.all([
				emit(`${name}-psl`, "contract.prisma", generateContractPrisma(options)),
				emit(`${name}-ts`, "contract.ts", generateContractTypeScript(options)),
			]);
			contracts[name] = { psl, ts };
		}),
	);
}, 120_000);

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const tablesOf = (contract: any, namespace = "public") =>
	contract.storage.namespaces[namespace].entries.table;

describe("prisma contract emit accepts both generators' output", () => {
	it.each(Object.keys(variants))("%s: PSL and TypeScript emit the same storage", (name) => {
		const { psl, ts } = contracts[name]!;
		if (name === "useUUID") {
			// Intentional difference: the PSL id is `String` (text) and the
			// TypeScript id `UuidString` (char(36)), kept so existing
			// contracts do not change. Everything else must match.
			for (const table of Object.values<any>(tablesOf(psl))) {
				expect(table.columns.id.codecId).toBe("pg/text@1");
			}
			for (const table of Object.values<any>(tablesOf(ts))) {
				expect(table.columns.id.codecId).toBe("sql/char@1");
				table.columns.id = undefined;
			}
			for (const table of Object.values<any>(tablesOf(psl))) table.columns.id = undefined;
			delete psl.storage.storageHash;
			delete ts.storage.storageHash;
		}
		expect(ts.storage).toEqual(psl.storage);
	});

	it("stores json as jsonb and literal unions as a checked text enum", () => {
		const profile = tablesOf(contracts.default!.psl).profile;
		expect(profile.columns.settings.codecId).toBe("pg/jsonb@1");
		expect(profile.columns.tags).toMatchObject({ codecId: "pg/text@1", many: {} });
		expect(profile.columns.status).toMatchObject({
			codecId: "pg/text@1",
			valueSet: { entityName: "ProfileStatus" },
		});
		expect(profile.checks.map((c: any) => c.expression)).toContain(`"status" IN ('pending-approval', 'active')`);
	});

	it("keeps the autoincrement id default", () => {
		expect(tablesOf(contracts.useNumberId!.ts).user.columns.id.default).toEqual({
			kind: "function",
			expression: "autoincrement()",
		});
	});

	it("generates ulid ids on create", () => {
		const user = contracts.ulid!.psl.execution.mutations.defaults.find(
			(entry: any) => entry.ref.entry === "user" && entry.ref.field === "id",
		);
		expect(user.onCreate).toMatchObject({ kind: "generator", id: "ulid" });
	});

	it("places every model in the configured namespace", () => {
		expect(Object.keys(tablesOf(contracts.namespace!.psl, "auth"))).toContain("user");
		expect(tablesOf(contracts.namespace!.psl, "public") ?? {}).toEqual({});
	});

	it("models a unique foreign key as a 1:1 relation", () => {
		const user = contracts.default!.psl.domain.namespaces.public.models.User;
		expect(user.relations.profile.cardinality).toBe("1:1");
		expect(user.relations.sessions.cardinality).toBe("1:N");
	});
});

const LIVE_PG_URL = process.env["LIVE_PG_URL"];

/**
 * The generated contracts against a real database: each case gets a fresh
 * database, `prisma db init` creates the tables from the emitted contract,
 * and Better Auth runs through the adapter on top.
 */
describe.skipIf(!LIVE_PG_URL)("generated contracts against LIVE Postgres", () => {
	async function liveAuth(project: string, config: Partial<Prisma8AdapterConfig>) {
		const database = `gen_${project.replace(/-/g, "_")}`;
		const client = new Client({ connectionString: LIVE_PG_URL });
		await client.connect();
		await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		await client.query(`CREATE DATABASE ${database}`);
		await client.end();
		const url = new URL(LIVE_PG_URL!);
		url.pathname = `/${database}`;
		await prisma(project, ["db", "init", "--db", url.toString()]);

		const json = JSON.parse(await readFile(join(dir, project, "contract.json"), "utf8"));
		const db = postgres({ contract: contractFromJson(json), url: url.toString() });
		const auth = betterAuth({
			database: prisma8Adapter(db as any, { provider: "postgresql", ...config }),
			emailAndPassword: { enabled: true },
			plugins: [fixture],
		});
		return { auth, adapter: (await auth.$context).adapter, close: () => db.runtime().close() };
	}

	it("ulid ids: the ORM mints them, and forced ids still fit", async () => {
		const { auth, adapter, close } = await liveAuth("ulid-psl", { idGenerator: "ulid" });
		try {
			const { user } = await auth.api.signUpEmail({
				body: { email: "ulid@example.com", password: "password1234", name: "U" },
			});
			const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
			expect(user.id).toMatch(ulid);
			const sessions = await adapter.findMany<{ id: string }>({
				model: "session",
				where: [{ field: "userId", value: user.id }],
			});
			expect(sessions).toHaveLength(1);
			expect(sessions[0]!.id).toMatch(ulid);
			// Better Auth's deterministic verification id is a 32-character
			// digest: why the id column is text rather than `Ulid` char(26).
			const forced = "a".repeat(32);
			const verification = await adapter.create<{ id: string }>({
				model: "verification",
				data: { id: forced, identifier: "i", value: "v", expiresAt: new Date() },
				forceAllowId: true,
			});
			expect(verification.id).toBe(forced);
		} finally {
			await close();
		}
	}, 60_000);

	it("text enums: exact strings round-trip and filter, in a non-public schema", async () => {
		const { auth, adapter, close } = await liveAuth("namespace-ts", { schema: "auth" });
		try {
			const { user } = await auth.api.signUpEmail({
				body: { email: "enum@example.com", password: "password1234", name: "E" },
			});
			const created = await adapter.create<Record<string, unknown>, { status: string }>({
				model: "profile",
				data: { userId: user.id, settings: { theme: "dark" }, tags: ["a"], scores: [1] },
			});
			expect(created.status).toBe("pending-approval");
			const find = (where: any[]) =>
				adapter.findMany<{ status: string; settings: unknown }>({ model: "profile", where });
			expect(await find([{ field: "status", value: "pending-approval" }])).toHaveLength(1);
			expect(
				await find([{ field: "status", operator: "contains", value: "approval" }]),
			).toHaveLength(1);
			expect(
				await find([
					{ field: "status", operator: "starts_with", value: "PENDING", mode: "insensitive" },
				]),
			).toHaveLength(1);
			expect(
				await find([{ field: "status", operator: "in", value: ["active", "pending-approval"] }]),
			).toHaveLength(1);
			await adapter.update({
				model: "profile",
				where: [{ field: "userId", value: user.id }],
				update: { status: "active" },
			});
			const [row] = await find([{ field: "status", operator: "ne", value: "pending-approval" }]);
			expect(row).toMatchObject({ status: "active", settings: { theme: "dark" } });
			// The CHECK constraint refuses any other value.
			await expect(
				adapter.update({
					model: "profile",
					where: [{ field: "userId", value: user.id }],
					update: { status: "bogus" },
				}),
			).rejects.toThrow();
		} finally {
			await close();
		}
	}, 60_000);
});
