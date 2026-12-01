import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { BetterAuthPlugin } from "@better-auth/core";
import { getAuthTables } from "better-auth/db";
import { admin, jwt, organization, twoFactor, username } from "better-auth/plugins";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
	try {
		await run(join(repo, "node_modules/.bin/prisma"), ["contract", "emit"], {
			cwd: project,
			env: { ...process.env, DO_NOT_TRACK: "1" },
		});
	} catch (error: any) {
		throw new Error(`prisma contract emit failed for ${name}:\n${error.stdout}\n${error.stderr}`);
	}
	return JSON.parse(await readFile(join(project, "contract.json"), "utf8"));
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
