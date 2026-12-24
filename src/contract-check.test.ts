import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { BetterAuthOptions } from "@better-auth/core";
import { SchemaMismatchError, schemaCheckFor } from "@better-auth/core/db/internal";
import sqlite from "@prisma/orm-sqlite/runtime";
import { contractFromJson } from "@prisma/orm-sqlite/static";
import { betterAuth } from "better-auth";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type CompareContractInput,
	compareContract,
	formatContractFindings,
	registerContractCheck,
} from "./contract-check";
import { prisma8Adapter } from "./prisma8-adapter";

/**
 * The contracts here come from the real `prisma contract emit`, since the
 * check reads parts of `db.contract` that no type describes. Broken ones are
 * edited copies of them.
 */

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, "..");

const CORE_MODELS = {
	User: `
  id            Text @id
  name          Text
  email         Text @unique
  emailVerified Boolean @default(false)
  image         Text?
  createdAt     DateTime
  updatedAt     DateTime`,
	Session: `
  id        Text @id
  expiresAt DateTime
  token     Text @unique
  createdAt DateTime
  updatedAt DateTime
  ipAddress Text?
  userAgent Text?
  userId    Text`,
	Account: `
  id                    Text @id
  accountId             Text
  providerId            Text
  userId                Text
  accessToken           Text?
  refreshToken          Text?
  idToken               Text?
  accessTokenExpiresAt  DateTime?
  refreshTokenExpiresAt DateTime?
  scope                 Text?
  password              Text?
  createdAt             DateTime
  updatedAt             DateTime`,
	Verification: `
  id         Text @id
  identifier Text
  value      Text
  expiresAt  DateTime
  createdAt  DateTime
  updatedAt  DateTime`,
};

/** PSL for the core models; `extra` lines go into `User`. */
function psl(capabilities: string, extra = "", { id = "String", tail = "" } = {}): string {
	const models = Object.entries(CORE_MODELS).map(([name, fields]) => {
		const body = (name === "User" ? fields + extra : fields)
			.replace(/\b(id|userId)( +)Text\b/g, `$1$2${id}`)
			.replace(/\bText\b/g, "String");
		return `model ${name} {${body}\n\n  @@map("${name.toLowerCase()}")\n}`;
	});
	const block = capabilities && `capabilities {\n${capabilities}\n}\n`;
	return `// use prisma-8\n${block}\n${models.join("\n\n")}\n${tail}`;
}

const SQLITE = "  +sqlite3_38\n  +sqliteDriver";
const POSTGRES = "  +postgres15\n  +postgresDriver";

let dir: string;

async function prisma(project: string, args: string[]): Promise<void> {
	try {
		await run(join(repo, "node_modules/.bin/prisma"), args, {
			cwd: join(dir, project),
			env: { ...process.env, DO_NOT_TRACK: "1" },
		});
	} catch (error: any) {
		throw new Error(`prisma ${args.join(" ")} failed:\n${error.stdout}\n${error.stderr}`);
	}
}

async function emit(project: string, facade: string, source: string): Promise<any> {
	await mkdir(join(dir, project));
	await writeFile(join(dir, project, "contract.prisma"), source);
	await writeFile(
		join(dir, project, "prisma.config.ts"),
		[
			'import { definePrismaConfig } from "prisma/config";',
			`import { defineConfig as ormConfig } from "@prisma/orm-${facade}/config";`,
			'export default definePrismaConfig({ orm: ormConfig({ contract: "./contract.prisma" }) });',
			"",
		].join("\n"),
	);
	await prisma(project, ["contract", "emit"]);
	return JSON.parse(await readFile(join(dir, project, "contract.json"), "utf8"));
}

let lite: any;
let pg: any;
let mongo: any;
let partial: any;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "prisma8-contract-check-"));
	await symlink(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
	[lite, partial, pg, mongo] = await Promise.all([
		emit("lite", "sqlite", psl(SQLITE)),
		// Prisma accepts this one; only Better Auth cannot work with it.
		emit(
			"partial",
			"sqlite",
			psl(SQLITE, "\n  tenant String").replace(/model Verification \{[^}]*\}/, "").replace("  image         String?\n", ""),
		),
		emit(
			"pg",
			"postgres",
			psl(
				POSTGRES,
				[
					"",
					"role Role @default(MEMBER)",
					"nick String(storage: varchar, length: 40)?",
					"score Float?",
					"big BigInt?",
					"prefs Json?",
					"flags Json(storage: jsonb)?",
					"tags String[]",
					"born TimestamptzTemporal?",
					'seen DateTime @default(now()) @map("seen_at")',
					'touched DateTime @onCreate(now()) @onUpdate(now()) @map("touched_at")',
				].join("\n  "),
				{
					id: "Uuid",
					tail: '\nenum Role {\n  @@type("pg/text@1")\n  MEMBER = "member"\n  ADMIN = "admin"\n}\n',
				},
			).replace(/( id +Uuid) @id/g, "$1 @id @default(sql`gen_random_uuid()`)"),
		),
		emit(
			"mongo",
			"mongo",
			psl("", '\n  synced DateTime @onCreate(now()) @map("synced_at")', { id: "ObjectId" })
				.replace(/ @default\(false\)/g, "")
				.replace(/( id +ObjectId @id)/g, '$1 @map("_id")'),
		),
	]);
}, 120_000);

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const check = (contract: unknown, input: Partial<CompareContractInput> = {}) =>
	compareContract({ contract, provider: "sqlite", options: {}, ...input });
const messages = (contract: unknown, input?: Partial<CompareContractInput>) =>
	check(contract, input).map((finding) => finding.message);

/** An edited copy of the SQLite contract. */
function edited(edit: (models: any, contract: any) => void, source = lite, namespace = "unbound"): any {
	const copy = structuredClone(source);
	edit(copy.domain.namespaces[namespace].models, copy);
	return copy;
}
const codec = (codecId: string) => ({ kind: "scalar", codecId });
const userField = (attribute: object): BetterAuthOptions => ({
	user: { additionalFields: { extra: attribute as any } },
});
const withExtra = (field: object, column: object = {}) =>
	edited((models, contract) => {
		models.User.fields.extra = { nullable: true, ...field };
		models.User.storage.fields.extra = { column: "extra" };
		contract.storage.namespaces.unbound.entries.table.user.columns.extra = column;
	});

describe("compareContract: working contracts pass", () => {
	it("accepts the core models on SQLite and MongoDB", () => {
		expect(check(lite)).toEqual([]);
		expect(check(mongo, { provider: "mongodb" })).toEqual([]);
		// The MongoDB lane ignores `idGenerator`.
		expect(check(mongo, { provider: "mongodb", idGenerator: "ulid" })).toEqual([]);
	});

	it("reads the flat namespace under its pre-8.0.1 name too", () => {
		const { unbound } = lite.domain.namespaces;
		const old = { ...lite, domain: { namespaces: { __unbound__: unbound } } };
		expect(check(old)).toEqual([]);
		expect(check(old, { usePlural: true })).toHaveLength(4);
	});

	it("accepts database-minted uuids, enums, varchar, Float, BigInt, Json, lists and Temporal", () => {
		const options: BetterAuthOptions = {
			advanced: { database: { generateId: "uuid" } },
			user: {
				additionalFields: {
					role: { type: ["member", "admin"], required: false },
					nick: { type: "string", required: false },
					score: { type: "number", required: false },
					big: { type: "number", required: false },
					prefs: { type: "json", required: false },
					flags: { type: "json", required: false },
					tags: { type: "string[]", required: false },
					born: { type: "date", required: false },
				},
			},
		};
		expect(check(pg, { provider: "postgresql", options })).toEqual([]);
		// Without those fields declared, each of them is nullable, a list or filled.
		expect(
			check(pg, { provider: "postgresql", options: { advanced: { database: { generateId: false } } } }),
		).toEqual([]);
	});

	it("accepts lists serialized to text or json where there are no scalar lists", () => {
		const options = userField({ type: "string[]", required: false });
		expect(check(withExtra({ type: codec("sqlite/text@1") }), { options })).toEqual([]);
		expect(check(withExtra({ type: codec("sqlite/json@1") }), { options })).toEqual([]);
	});

	it("accepts an unknown codec, a transformed field and a text field PostgreSQL parses", () => {
		const extra = withExtra({ type: codec("acme/thing@1") });
		expect(check(extra, { options: userField({ type: "date", required: false }) })).toEqual([]);
		expect(
			check(withExtra({ type: codec("sqlite/integer@1") }), {
				options: userField({ type: "string", required: false, transform: { input: Number } }),
			}),
		).toEqual([]);
	});

	it("accepts serial ids, including an id held without a reference", () => {
		const serial = edited((models) => {
			for (const model of Object.values<any>(models)) {
				for (const name of ["id", "userId"]) {
					if (model.fields[name]) model.fields[name].type = codec("sqlite/integer@1");
				}
			}
			models.Session.fields.activeOrganizationId = { nullable: true, type: codec("sqlite/integer@1") };
		});
		const options: BetterAuthOptions = {
			advanced: { database: { generateId: "serial" } },
			session: { additionalFields: { activeOrganizationId: { type: "string", required: false } } },
		};
		expect(check(serial, { options })).toEqual([]);
	});

	it("does not ask for tables Better Auth does not use", () => {
		const noTables = edited((models) => {
			delete models.Session;
			delete models.Verification;
		});
		const plugin = {
			id: "own-ddl",
			schema: { audit: { disableMigration: true, fields: { note: { type: "string" as const } } } },
		};
		const secondaryStorage = {} as NonNullable<BetterAuthOptions["secondaryStorage"]>;
		expect(check(noTables, { options: { secondaryStorage, plugins: [plugin] } })).toEqual([]);
		expect(messages(noTables, { options: { rateLimit: { storage: "database" } } })).toEqual([
			'Model "Session" is missing.',
			'Model "Verification" is missing.',
			'Model "RateLimit" is missing.',
		]);
	});

	it("reads a variant's inherited fields from its base", () => {
		const variant = edited((models) => {
			const { User } = models;
			const { name, ...own } = User.fields;
			models.Party = {
				fields: { name, kind: { nullable: false, type: codec("sqlite/text@1") } },
				discriminator: { field: "kind" },
				storage: { table: "party", namespaceId: "unbound", fields: { name: { column: "name" }, kind: { column: "kind" } } },
			};
			User.fields = own;
			User.base = { model: "Party", namespace: "unbound" };
		});
		expect(check(variant)).toEqual([]);
	});

	it("says nothing about a contract whose shape it does not know", () => {
		for (const contract of [undefined, null, {}, { domain: {} }, { domain: { namespaces: { other: {} } } }]) {
			expect(check(contract)).toEqual([]);
		}
		expect(check({ domain: { namespaces: {} } }, { provider: "mongodb" })).toEqual([]);
	});
});

describe("compareContract: problems", () => {
	it("lists every problem of an incomplete contract at once", () => {
		const findings = check(partial);
		expect(findings.map(({ kind, table }) => [kind, table])).toEqual([
			["missing-column", "User"],
			["missing-table", "Verification"],
			["unexpected-required-column", "User"],
		]);
		expect(formatContractFindings(findings)).toBe(
			[
				"[prisma8] The Prisma contract does not match your Better Auth configuration:",
				"",
				'  - Field "User.image" is missing.',
				'  - Model "Verification" is missing.',
				'  - Field "User.tenant" is required and has no default, but Better Auth never writes it. Make it optional or give it a default.',
				"",
				"Correct the fields above that are not missing in your contract source.",
				"Run `npx auth generate` to add what is missing, then `npx prisma contract emit`, and update the database (`npx prisma db update`, or a migration).",
			].join("\n"),
		);
	});

	it("uses the names the adapter looks up: modelName, usePlural, fieldName, schema, collection", () => {
		const options: BetterAuthOptions = {
			user: { modelName: "auth_user", fields: { email: "email_address" } },
		};
		expect(messages(lite, { options, usePlural: true })[0]).toBe('Model "Auth_users" is missing.');
		expect(messages(lite, { options: { user: { fields: { email: "email_address" } } } })).toEqual([
			'Field "User.email_address" is missing.',
			'Field "User.email" is required and has no default, but Better Auth never writes it. Make it optional or give it a default.',
		]);
		expect(messages(pg, { provider: "postgresql", schema: "auth" })[0]).toBe('Model "auth.User" is missing.');
		expect(messages(mongo, { provider: "mongodb", options })[0]).toBe(
			'No model is mapped to the collection "auth_user".',
		);
	});

	it("reports an optional field the contract requires, unless something fills it", () => {
		const required = edited((models) => {
			models.User.fields.image.nullable = false;
		});
		expect(messages(required)).toEqual([
			'Field "User.image" is required, but Better Auth may leave it empty. Make it optional or give it a default.',
		]);
		const defaulted = structuredClone(required);
		defaulted.storage.namespaces.unbound.entries.table.user.columns.image.default = { kind: "literal", value: "" };
		expect(check(defaulted)).toEqual([]);
		const byBetterAuth = userField({ type: "string", required: false, defaultValue: "x" });
		const extra = withExtra({ nullable: false, type: codec("sqlite/text@1") });
		expect(check(extra, { options: byBetterAuth })).toEqual([]);
	});

	it("matches generators by column, not field name", () => {
		const unfilled = edited(
			(_, contract) => {
				contract.execution.mutations.defaults = [];
			},
			pg,
			"public",
		);
		const options: BetterAuthOptions = { advanced: { database: { generateId: "uuid" } } };
		expect(messages(unfilled, { provider: "postgresql", options })).toEqual([
			'Field "User.touched" is required and has no default, but Better Auth never writes it. Make it optional or give it a default.',
		]);
		const mongoUnfilled = { ...mongo, execution: undefined };
		expect(messages(mongoUnfilled, { provider: "mongodb" })).toHaveLength(1);
	});

	it.each([
		["string", { type: codec("sqlite/integer@1") }],
		["string", { type: codec("sqlite/datetime@1") }],
		["string", { type: codec("sqlite/text@1"), many: {} }],
		["number", { type: codec("sqlite/boolean@1") }],
		["boolean", { type: codec("sqlite/text@1") }],
		["date", { type: codec("sqlite/integer@1") }],
		["date", { type: codec("sqlite/text@1") }],
		["json", { type: codec("sqlite/datetime@1") }],
		["string[]", { type: codec("sqlite/boolean@1") }],
	])("reports a %s stored as %o", (type, field) => {
		const findings = check(withExtra(field), { options: userField({ type, required: false }) });
		expect(findings).toMatchObject([{ kind: "wrong-column-type", table: "User", column: "extra" }]);
		expect(findings[0]!.message).toContain(`cannot hold the ${type} Better Auth stores in it.`);
	});

	it("reports a native list stored in a single value, and a core date kept as text", () => {
		const options: BetterAuthOptions = {
			advanced: { database: { generateId: "uuid" } },
			user: { additionalFields: { nick: { type: "string[]" }, born: { type: "date" } } },
		};
		const asText = edited(
			(models) => {
				models.Session.fields.expiresAt.type = codec("pg/text@1");
				// The app's own date may be text it parses itself.
				models.User.fields.born.type = codec("pg/text@1");
			},
			pg,
			"public",
		);
		expect(check(asText, { provider: "postgresql", options }).map((f) => (f as any).column)).toEqual([
			"nick",
			"expiresAt",
		]);
	});

	it("reports an id that cannot hold the ids Better Auth generates", () => {
		const integerId = edited((models) => {
			models.User.fields.id.type = codec("sqlite/integer@1");
		});
		expect(messages(integerId)).toEqual([
			'Field "User.id" is sqlite/integer@1, which cannot hold the ids Better Auth generates. Change its type, or set `advanced.database.generateId` to match it.',
		]);
		for (const generateId of ["serial", false, () => "1"] as const) {
			expect(check(integerId, { options: { advanced: { database: { generateId } } } })).toEqual([]);
		}
		// A hook can supply the id.
		expect(check(integerId, { options: { databaseHooks: {} } })).toEqual([]);
		// Default ids are not uuids.
		expect(check(pg, { provider: "postgresql" })).toHaveLength(4);
		// ObjectIds refuse uuids.
		expect(
			check(mongo, { provider: "mongodb", options: { advanced: { database: { generateId: "uuid" } } } }),
		).toHaveLength(4);
	});

	it("reports an id without the generator `idGenerator` promises", () => {
		const findings = check(lite, { idGenerator: "ulid" });
		expect(findings).toHaveLength(4);
		expect(findings[0]!.message).toContain("Add the matching `@onCreate(...)`.");
	});
});

describe("registerContractCheck", () => {
	const input = (extra: Partial<CompareContractInput> = {}): CompareContractInput => ({
		contract: partial,
		provider: "sqlite",
		options: {},
		...extra,
	});

	it("rejects every call with one error carrying the message and the findings", async () => {
		const adapter = {};
		registerContractCheck(adapter, input());
		const registered = schemaCheckFor(adapter)!;
		const error: any = await Promise.resolve(registered()).catch((reason) => reason);
		// Better Auth 1.7.3 to 1.7.21 only logs the message of this class.
		expect(error).toBeInstanceOf(SchemaMismatchError);
		expect(error.code).toBe("SCHEMA_MISMATCH");
		expect(error.message).toMatch(/^\[prisma8\] The Prisma contract does not match/);
		expect(error.findings).toEqual(check(partial));
		await expect(registered()).rejects.toBe(error);
	});

	it("resolves for a complete contract, and registers nothing without one", async () => {
		const adapter = {};
		registerContractCheck(adapter, input({ contract: lite }));
		expect(schemaCheckFor(adapter)!()).toBeUndefined();
		const bare = {};
		registerContractCheck(bare, input({ contract: undefined }));
		expect(schemaCheckFor(bare)).toBeUndefined();
	});

	it("lets requests through, with a warning, when the comparison itself throws", () => {
		const log = vi.fn();
		const contract = {
			get domain(): never {
				throw new Error("unreadable");
			},
		};
		const adapter = {};
		registerContractCheck(adapter, input({ contract, options: { logger: { log } } }));
		const registered = schemaCheckFor(adapter)!;
		expect(registered()).toBeUndefined();
		expect(registered()).toBeUndefined();
		expect(log).toHaveBeenCalledOnce();
		expect(log.mock.calls[0]).toEqual(["warn", expect.stringContaining("unreadable")]);
	});
});

/** Real Better Auth on a real SQLite file. */
describe("in a Better Auth instance", () => {
	async function start(project: string, contract: any, validateSchema?: boolean) {
		const path = join(dir, project, `${validateSchema}.db`);
		await prisma(project, ["db", "init", "--db", path]);
		const db = sqlite({ contract: contractFromJson(contract), path });
		const config = { provider: "sqlite" as const };
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "a-secret-of-at-least-thirty-two-characters",
			logger: { disabled: true },
			emailAndPassword: { enabled: true },
			...(validateSchema === undefined ? {} : { advanced: { database: { validateSchema } } }),
			database: (options: BetterAuthOptions) => {
				const adapter = prisma8Adapter(db as any, config)(options);
				registerContractCheck(adapter, { ...config, contract: db.contract, options });
				return adapter;
			},
		});
		return { auth, close: () => db.close() };
	}
	const body = { email: "a@example.com", password: "password1234", name: "A" };

	it("works with a complete contract", async () => {
		const { auth, close } = await start("lite", lite);
		try {
			const { user } = await auth.api.signUpEmail({ body });
			expect(user.email).toBe(body.email);
			expect((await auth.handler(new Request("http://localhost:3000/api/auth/ok"))).status).toBe(200);
		} finally {
			await close();
		}
	}, 60_000);

	it("fails requests with the message when the contract is incomplete", async () => {
		const { auth, close } = await start("partial", partial);
		try {
			await expect(auth.api.signUpEmail({ body })).rejects.toThrow(/Model "Verification" is missing/);
			// `auth check` calls this one.
			const context: any = await auth.$context;
			await expect(context.explicitSchemaCheck()).rejects.toThrow(/npx prisma contract emit/);
		} finally {
			await close();
		}
	}, 60_000);

	it("does not check requests with `validateSchema: false`, but still answers `auth check`", async () => {
		const { auth, close } = await start("partial", partial, false);
		try {
			// The ORM's own error instead.
			await expect(auth.api.signUpEmail({ body })).rejects.not.toThrow(/does not match your Better Auth/);
			const context: any = await auth.$context;
			expect(context.checkSchema).toBeUndefined();
			await expect(context.explicitSchemaCheck()).rejects.toThrow(/npx prisma contract emit/);
		} finally {
			await close();
		}
	}, 60_000);
});
