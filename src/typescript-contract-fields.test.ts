import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BetterAuthDBSchema } from "@better-auth/core/db";
import { getAuthTables } from "better-auth/db";
import { admin, organization, twoFactor, username } from "better-auth/plugins";
import { afterAll, describe, expect, it } from "vitest";
import { createPrisma8Schema, type GenerateContractOptions } from "./schema-generator";
import { generateContractTypeScript } from "./typescript-contract-generator";
import { mergeTypeScriptContract } from "./typescript-contract-merge";

/**
 * Enabling a plugin on a contract that already has Better Auth's models: the
 * plugin's fields belong in those models, which `generate` used to report as
 * "already up to date".
 */

const core = getAuthTables({});
const withPlugins = getAuthTables({ plugins: [twoFactor(), admin(), username(), organization()] });

const generatorOptions = (
	tables: BetterAuthDBSchema,
	overrides: Partial<GenerateContractOptions> = {},
): GenerateContractOptions => ({ tables, provider: "postgresql", ...overrides });

const merge = (existingSource: string, tables: BetterAuthDBSchema, overrides?: Partial<GenerateContractOptions>) =>
	mergeTypeScriptContract({ existingSource, generatorOptions: generatorOptions(tables, overrides) });

/** Merges, and proves that a second run finds nothing left to do. */
async function mergeOnce(source: string, tables: BetterAuthDBSchema, overrides?: Partial<GenerateContractOptions>) {
	const result = await merge(source, tables, overrides);
	expect(result.unsupportedReason).toBeUndefined();
	const code = result.code!;
	expect(generateContractTypeScript({ ...generatorOptions(tables, overrides), existingSchema: code })).toBe("");
	expect((await merge(code, tables, overrides)).code).toBe(code);
	return code;
}

/** Every line of `before` is still there, in order, apart from the lines `changed` lists. */
function expectOnlyInsertions(before: string, after: string, changed: string[] = []) {
	const lines = after.split("\n");
	let from = 0;
	for (const line of before.split("\n")) {
		if (changed.includes(line.trim())) continue;
		const at = lines.indexOf(line, from);
		expect(at, `lost or moved: ${line}\n---\n${after}`).toBeGreaterThanOrEqual(from);
		from = at + 1;
	}
}

const directory = join(process.cwd(), "node_modules", ".contract-check-fields");
mkdirSync(directory, { recursive: true });
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** Type-checks `code` with the real `tsc`, then builds the contract by importing it. */
async function build(name: string, code: string) {
	const path = join(directory, `${name}.ts`);
	writeFileSync(path, code, "utf8");
	try {
		execFileSync(
			process.execPath,
			[
				join(process.cwd(), "node_modules", "typescript", "bin", "tsc"),
				"--ignoreConfig", "--noEmit", "--strict", "--exactOptionalPropertyTypes",
				"--target", "ES2022", "--module", "ESNext", "--moduleResolution", "Bundler",
				"--skipLibCheck", path,
			],
			{ stdio: "pipe", encoding: "utf8" },
		);
	} catch (error) {
		throw new Error(`${(error as { stdout: string }).stdout}\n${code}`);
	}
	const { contract } = (await import(/* @vite-ignore */ path)) as { contract: any };
	const namespace = (Object.values(contract.domain.namespaces) as any[]).find((n) => n.models);
	const storage = Object.values(contract.storage.namespaces).find((n: any) => n.entries?.table) as any;
	return { contract, models: namespace.models, tables: storage.entries.table };
}

/** Everything a contract says, with the order things were declared in taken out. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
	}
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, child]) => [key, canonical(child)]),
	);
}

const HEADER = `import { defineContract, postgres18, postgresDriver } from "@prisma/orm-postgres/contract-builder";
`;
const OPEN = "defineContract({ requiredCapabilities: [...postgres18, ...postgresDriver] }, ";

/** One `user` table with a plain field, and whatever `extra` a plugin adds. */
const userWith = (
	extra: BetterAuthDBSchema[string]["fields"],
	indexes?: BetterAuthDBSchema[string]["indexes"],
): BetterAuthDBSchema => ({
	user: { modelName: "user", fields: { name: { type: "string" }, ...extra }, ...(indexes ? { indexes } : {}) },
});
const nick = userWith({ nick: { type: "string", required: false } });

describe("plugins that add fields to existing models", () => {
	it.each(["postgresql", "sqlite", "mysql", "mariadb"] as const)(
		"%s: merging into the core contract gives the contract a fresh generate gives",
		async (provider) => {
			const existing = generateContractTypeScript(generatorOptions(core, { provider }));
			const code = await mergeOnce(existing, withPlugins, { provider });
			expect(code).toContain("twoFactorEnabled: field.column(type.Boolean()).optional().default(false),");
			expectOnlyInsertions(existing, code);

			const merged = await build(`plugins-merged-${provider}`, code);
			const fresh = await build(
				`plugins-fresh-${provider}`,
				generateContractTypeScript(generatorOptions(withPlugins, { provider })),
			);
			expect(Object.keys(merged.tables.user.columns)).toEqual(
				expect.arrayContaining(["twoFactorEnabled", "role", "banned", "username"]),
			);
			expect(canonical(merged.tables)).toEqual(canonical(fresh.tables));
			expect(canonical(merged.models)).toEqual(canonical(fresh.models));
		},
		120_000,
	);

	it("goes through createPrisma8Schema, and a second generate is a no-op", async () => {
		const run = (existingSchema: string) =>
			createPrisma8Schema({
				...generatorOptions(getAuthTables({ plugins: [admin()] })),
				file: "contract.ts",
				existingSchema,
			});
		const existing = generateContractTypeScript(generatorOptions(core));
		const first = await run(existing);
		expect(first.overwrite).toBe(true);
		expect(first.code).toContain("banned: field.column(type.Boolean()).optional().default(false),");
		expect((await run(first.code!)).code).toBe("");
	});
});

describe("relations, indexes and uniques of new fields", () => {
	const tables: BetterAuthDBSchema = {
		team: { modelName: "team", order: 1, fields: { title: { type: "string" } } },
		user: {
			modelName: "user",
			order: 2,
			fields: {
				name: { type: "string" },
				teamId: {
					type: "string",
					required: false,
					index: true,
					references: { model: "team", field: "id", onDelete: "set null" },
				},
				managerId: { type: "string", required: false, references: { model: "user", field: "id", onDelete: "set null" } },
				handle: { type: "string", required: false },
			},
			indexes: [{ fields: ["name", "handle"], unique: true }, { fields: ["handle", "name"], name: "by_handle" }],
		},
	};

	it("turns a plain .sql({ table }) into the callback form and adds the stage that is absent", async () => {
		const existing = `${HEADER}
export const contract = ${OPEN}({ field, model, type }) => {
  // teams come first
  const Team = model("Team", { fields: { id: field.column(type.String()).id(), title: field.column(type.String()) } });

  const User = model("User", {
    fields: {
      id: field.column(type.String()).id(),
      name: field.column(type.String()) // no trailing comma
    }
  }).sql({ table: "user" });

  return { models: { Team, User } };
});
`;
		const code = await mergeOnce(existing, tables);
		expect(code).toContain("name: field.column(type.String()), // no trailing comma");
		expect(code).toContain(".sql(({ cols, constraints }) => ({ table: \"user\"");
		expect(code).toContain("  // teams come first\n");

		const { models, tables: built } = await build("constraints", code);
		expect(models.User.relations).toMatchObject({
			team: { to: { model: "Team" }, cardinality: "N:1" },
			manager: { to: { model: "User" }, cardinality: "N:1" },
			users: { to: { model: "User" }, cardinality: "1:N" },
		});
		expect(models.Team.relations.users).toMatchObject({ to: { model: "User" }, cardinality: "1:N" });
		const json = JSON.stringify(built.user);
		expect(json).toContain("by_handle");
		expect(built.user.foreignKeys).toHaveLength(2);
		expect(built.user.uniques).toHaveLength(1);
	}, 60_000);

	it("extends the lists a callback stage already has, and binds the helpers it lacks", async () => {
		const existing = `${HEADER.replace("defineContract,", "defineContract, check, sql,")}
export const contract = ${OPEN}({ field, model, rel, type }) => {
	const Team = model("Team", {
		fields: {
			id: field.column(type.String()).id(),
			title: field.column(type.String()),
			ownerName: field.column(type.String()),
		},
	})
		.attributes(({ fields, constraints }) => ({
			uniques: [constraints.unique([fields.title, fields.ownerName])],
		}))
		.sql(({ cols, constraints }) => ({
			indexes: [
				constraints.index([cols.ownerName]) /* mine */ ,
			],
		}));

	const User = model("User", {
		fields: {
			id: field.column(type.String()).id(),
			name: field.column(type.String()),
		},
	}).sql(({ cols }) => ({
		checks: [check({ name: "named", expression: sql\`name <> ''\` })],
	}));

	return {
		models: {
			Team: Team.relations({}),
			User: User,
		},
	};
});
`;
		const extended: BetterAuthDBSchema = {
			...tables,
			team: {
				...tables.team!,
				fields: { ...tables.team!.fields, slug: { type: "string", index: true }, region: { type: "string" } },
				indexes: [{ fields: ["slug", "region"], unique: true }],
			},
		};
		const code = await mergeOnce(existing, extended);
		expect(code).toContain(".sql(({ cols, constraints }) => ({\n\t\tchecks:");
		expect(code).toContain("\t\t\t\tconstraints.index([cols.slug]),\n");
		expect(code).not.toMatch(/^\t* {2}/m);

		const { tables: built } = await build("lists", code);
		expect(built.Team.uniques).toHaveLength(2);
		expect(built.Team.indexes.length).toBeGreaterThanOrEqual(2);
		expect(JSON.stringify(built.User)).toContain("named");
	}, 60_000);

	it("names a relation around one the user already has, and uses the user's own field keys", async () => {
		const existing = `${HEADER}
export const contract = ${OPEN}({ field, model, rel, type }) => {
  const Team = model("Team", {
    fields: {
      key: field.column(type.String()).id().column("id"),
      title: field.column(type.String()),
      captainId: field.column(type.String()),
    },
  });
  const User = model("User", {
    fields: {
      id: field.column(type.String()).id(),
      fullName: field.column(type.String()).column("name"),
      ownTeam: field.column(type.String()),
    },
  });
  return {
    models: {
      Team: Team.relations({ users: rel.belongsTo(User, { from: "captainId", to: "id" }) }),
      User: User.relations({ team: rel.belongsTo(Team, { from: "ownTeam", to: "key" }) }),
    },
  };
});
`;
		const code = await mergeOnce(existing, tables);
		expect(code).toContain('team_teamId: rel.belongsTo(Team, { from: "teamId", to: "key" }),');
		expect(code).toContain('users_teamId: rel.hasMany(User, { by: "teamId" }),');
		expect(code).toContain("Team.refs.key,");
		expect(code).toContain("constraints.unique([fields.fullName, fields.handle]),");
		await build("renamed", code);
	}, 60_000);
});

describe("what counts as already present", () => {
	const source = (field: string, scaffold = "") => `${HEADER}
export const contract = defineContract({ requiredCapabilities: [...postgres18, ...postgresDriver]${scaffold} }, ({ field, model, type }) => {
  const nickField = field.column(type.String()).optional();
  const names = { nick: nickField };
  const User = model("User", {
    fields: {
      id: field.column(type.String()).id(),
      name: field.column(type.String()),
      ${field},
    },
  });
  return { models: { User } };
});
`;

	it.each([
		["the same name with another type", "nick: field.column(type.Int())"],
		["the same name stored in another column", 'nick: field.column(type.String()).column("nickname")'],
		["a quoted key", '"nick": field.column(type.String())'],
		["another name for the same column", 'alias: field.column(type.String()).optional().column("nick")'],
		["a field held in a const", "nick: nickField"],
		["a spread of a readable object", "...names"],
	])("%s", async (_label, field) => {
		const existing = source(field);
		expect(generateContractTypeScript({ ...generatorOptions(nick), existingSchema: existing })).toBe("");
		expect((await merge(existing, nick)).code).toBe(existing);
	});

	it("a column named by the contract's snake_case naming", async () => {
		const tables = userWith({ pinCode: { type: "string", fieldName: "pin_code" } });
		const named = source("pinCode: field.column(type.String())", ', naming: { columns: "snake_case" }');
		expect(generateContractTypeScript({ ...generatorOptions(tables), existingSchema: named })).toBe("");
		// Without the naming those are two different columns.
		const plain = source("pinCode: field.column(type.String())");
		expect((await merge(plain, tables)).code).toContain('pin_code: field.column(type.String()).column("pin_code"),');
	});
});

describe("formatting", () => {
	const oneLine = (fields: string) =>
		`${HEADER}
export const contract = ${OPEN}({ field, model, type }) => {
  const User = model("User", { fields: ${fields} });
  return { models: {User} };
});
`;

	it.each([
		["a one-line literal", "{ id: field.column(type.String()).id(), name: field.column(type.String()) }"],
		["no space before the brace", "{id: field.column(type.String()).id(), name: field.column(type.String())}"],
		["a last field ending on the brace's line", "{\n    id: field.column(type.String()).id(),\n    name: field.column(\n      type.String()) }"],
		["a comment before the trailing comma", "{\n    id: field.column(type.String()).id(),\n    name: field.column(type.String()) /* , */ ,\n  }"],
	])("%s stays valid", async (label, fields) => {
		const code = await mergeOnce(oneLine(fields), nick);
		const { tables } = await build(`format-${label.replace(/\W+/g, "-")}`, code);
		expect(Object.keys(tables.User.columns).sort()).toEqual(["id", "name", "nick"]);
	}, 60_000);

	it("keeps CRLF line endings", async () => {
		const existing = generateContractTypeScript(generatorOptions(core)).replaceAll("\n", "\r\n");
		const code = await mergeOnce(existing, withPlugins);
		expect(code.replaceAll("\r\n", "")).not.toContain("\n");
		expectOnlyInsertions(existing, code);
	});
});

describe("models declared at module level", () => {
	const existing = (imports: string) => `import {
	defineContract,
	${imports}
	postgres18,
	postgresDriver,
	rel,
} from "@prisma/orm-postgres/contract-builder";

export const User = model("User", {
	fields: { id: field.column(type.String()).id(), name: field.column(type.String()) },
});

export const contract = defineContract({ requiredCapabilities: [...postgres18, ...postgresDriver] }, () => {
	return { models: { User } };
});
`;

	it("imports the helpers a new field needs, leaving the factory alone", async () => {
		const code = await mergeOnce(existing("field,\n\tmodel,\n\ttype,"), {
			user: { modelName: "user", fields: { name: { type: "string" }, seenAt: { type: "date", onUpdate: () => new Date() } } },
		});
		expect(code).toContain("\trel, gen,\n} from");
		expect(code).toContain("}, () => {");
		await build("module-level", code);
	}, 60_000);

	it("declines a foreign key to a model only the factory can see", async () => {
		const result = await merge(existing("field,\n\tmodel,\n\ttype,"), {
			...userWith({ teamId: { type: "string", references: { model: "team", field: "id" } } }),
			team: { modelName: "team", fields: {} },
		});
		expect(result.code).toBeUndefined();
		expect(result.unsupportedReason).toContain('needs a foreign key to "Team", which is only in scope inside the factory');
	});
});

describe("shapes it declines, with the code to paste", () => {
	const contract = (body: string, map = "User") =>
		`${HEADER}
export const contract = ${OPEN}({ field, model, rel, type }) => {
${body}
  return { models: { ${map} } };
});
`;
	const id = "id: field.column(type.String()).id()";
	const name = "name: field.column(type.String())";
	const teamed: BetterAuthDBSchema = {
		...userWith({ teamId: { type: "string", index: true, references: { model: "team", field: "id" } } }),
		team: { modelName: "team", fields: {} },
	};
	const team = `const Team = model("Team", { fields: { ${id} } });`;

	it.each<[string, string, BetterAuthDBSchema, string]>([
		[
			"fields spread from a call",
			contract(`const User = model("User", { fields: { ${id}, ${name}, ...extras() } });`),
			nick,
			'"User" declares fields through `extras()`',
		],
		[
			"a field built by a helper, whose column is unknown",
			contract(`const User = model("User", { fields: { ${id}, ${name}, other: text() } });`),
			nick,
			'the column of "User.other" cannot be read',
		],
		[
			"fields held in a variable",
			contract(`const userFields = { ${id}, ${name} };\nconst User = model("User", { fields: userFields });`),
			nick,
			'the fields of "User" are declared in a separate variable',
		],
		[
			"no id",
			contract(`const User = model("User", { fields: { ${name}, uid: field.column(type.Int()).id() } });`),
			nick,
			'"User" has no "id" field',
		],
		[
			"a relation with the field's name",
			contract(
				`${team}\nconst User = model("User", { fields: { ${id}, ${name} } });`,
				'Team, User: User.relations({ nick: rel.hasMany(Team, { by: "id" }) })',
			),
			nick,
			'"User" already has a relation named "nick"',
		],
		[
			"constraints computed by the callback",
			contract(
				`${team}\nconst User = model("User", { fields: { ${id}, ${name} } }).sql((ctx) => build(ctx));`,
				"Team, User",
			),
			teamed,
			`"User"'s .sql(...) is not given an object literal`,
		],
		[
			"an indexes list that is not an array literal",
			contract(
				`${team}\nconst User = model("User", { fields: { ${id}, ${name} } }).sql(({ cols }) => ({ indexes: list(cols) }));`,
				"Team, User",
			),
			teamed,
			`"User"'s .sql(...) does not write its indexes as an array literal`,
		],
		[
			"a stage with a spread",
			contract(
				`${team}\nconst User = model("User", { fields: { ${id}, ${name} } }).sql({ ...shared });`,
				"Team, User",
			),
			teamed,
			`"User"'s .sql(...) does not write its indexes as an array literal`,
		],
		[
			"an unrecognized entry that needs a relation",
			contract(`${team}\nconst User = model("User", { fields: { ${id}, ${name} } });`, "Team: wrap(Team), User"),
			teamed,
			'the "Team" entry in the models map is not a bare reference',
		],
		[
			"a model the map does not include",
			contract(`${team}\nconst User = model("User", { fields: { ${id}, ${name} } });`),
			teamed,
			'already declares a "Team" that the models map does not include',
		],
		[
			"Prisma's inline shape",
			`${HEADER}export const contract = ${OPEN}({ field, model, type }) => ({ models: { User: model("User", { fields: { ${id}, ${name} } }) } }));`,
			nick,
			"implicit-return arrow functions are not supported",
		],
	])("%s", async (_label, existing, tables, reason) => {
		const result = await merge(existing, tables);
		expect(result.code).toBeUndefined();
		expect(result.unsupportedReason).toContain(reason);

		// The paste path is what the user sees instead.
		const failure = createPrisma8Schema({
			...generatorOptions(tables),
			file: "contract.ts",
			existingSchema: existing,
		});
		await expect(failure).rejects.toThrow(reason);
		const pasted = tables === nick ? "nick: field.column(type.String()).optional()," : "teamId: field.column(type.String()),";
		await expect(failure).rejects.toThrow(pasted);
	});

	it("says nothing is missing when an unreadable model visibly has every field", () => {
		const existing = contract(
			`const User = model("User", { fields: { ${id}, ${name}, nick: text(), ...extras() } });`,
		);
		expect(generateContractTypeScript({ ...generatorOptions(nick), existingSchema: existing })).toBe("");
	});
});
