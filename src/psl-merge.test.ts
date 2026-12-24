import type { BetterAuthDBSchema, DBFieldAttribute } from "@better-auth/core/db";
import { describe, expect, it } from "vitest";
import { createPrisma8Schema, type GenerateContractOptions } from "./schema-generator";

/**
 * Inserting into model blocks a contract already has. Every result here is
 * checked for the two promises that make it safe to overwrite the user's file:
 * nothing that was there changed, and running again adds nothing.
 */

type Fields = Record<string, DBFieldAttribute>;

const tables = (fields: Fields, more: BetterAuthDBSchema = {}): BetterAuthDBSchema => ({
	user: { modelName: "user", order: 1, fields },
	...more,
});

const flag: Fields = { flag: { type: "boolean", required: false } };

async function merge(
	existingSchema: string,
	schema: BetterAuthDBSchema,
	options: Partial<GenerateContractOptions> = {},
): Promise<string> {
	const base = { tables: schema, provider: "postgresql" as const, ...options };
	const { code, overwrite } = await createPrisma8Schema({ ...base, existingSchema });
	if (code === "") return existingSchema;
	expect(overwrite).toBe(true);
	expectOnlyInsertions(existingSchema, code);
	expect((await createPrisma8Schema({ ...base, existingSchema: code })).code).toBe("");
	return code;
}

/** Each existing character still appears, in order. */
function expectOnlyInsertions(before: string, after: string): void {
	let position = 0;
	for (const char of after) if (char === before[position]) position++;
	expect(position).toBe(before.length);
}

describe("where new fields go", () => {
	it("follows the last field, before the block attributes, in the block's indentation", async () => {
		const existing = [
			"model User {",
			"\tid    String @id // key",
			"\temail String @unique // unique { address",
			"",
			'\t@@map("user")',
			"}",
			"",
		].join("\n");
		expect(await merge(existing, tables({ ...flag, email: { type: "string" } }))).toBe(
			existing.replace("address\n", "address\n\tflag  Boolean?\n"),
		);
	});

	it("keeps CRLF line endings throughout", async () => {
		const existing = 'model User {\r\n  id String @id\r\n\r\n  @@map("user")\r\n}\r\n';
		const code = await merge(
			existing,
			tables(flag, { token: { modelName: "token", fields: {} } }),
		);
		expect(code).toContain("  id String @id\r\n  flag Boolean?\r\n\r\n");
		expect(code).toContain("model Token {\r\n");
		expect(code.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
	});

	it("opens up one-line and empty models", async () => {
		expect(await merge('model User { id String @id @@map("user") }', tables(flag))).toBe(
			'model User { id String @id\n  flag Boolean?\n @@map("user") }',
		);
		expect(await merge("model User {}\n", tables({}))).toMatch(
			/^model User \{\n  id String @id \/\/ .*\n\}\n$/,
		);
	});

	it("is not misled by braces and keywords in strings, comments and other blocks", async () => {
		const existing = [
			"/* model User { } */",
			"// model User { }",
			'policy_select p { using = sql`flag } model User {` }',
			"model User {",
			'  id   String @id @default("} // \\" flag Boolean")',
			"  note String /* } */ @default(",
			"    '{'",
			"  ) /* a",
			"  } */",
			"  // flag Boolean",
			"}",
			"model Users { flag Boolean }",
		].join("\n");
		const code = await merge(existing, tables(flag));
		expect(code).toContain("  )\n  flag Boolean?\n /* a\n");
	});

	it("adds to a model inside its namespace, and only there", async () => {
		const existing = [
			"model User { id String @id }",
			"namespace auth {",
			"  model User {",
			"    id String @id",
			"  }",
			"}",
			"",
		].join("\n");
		const code = await merge(existing, tables(flag), { namespace: "auth" });
		expect(code).toBe(existing.replace("    id String @id\n", "    id String @id\n    flag Boolean?\n"));
		expect(await merge(existing, tables(flag))).toContain("model User { id String @id\n  flag Boolean?\n }");
	});

	it("notes a required field that rows already in the table would lack", async () => {
		const code = await merge(
			"model User {\n  id String @id\n}\n",
			tables({
				rank: { type: "number", required: true },
				level: { type: "number", required: true, defaultValue: 1 },
			}),
		);
		expect(code).toMatch(/rank +Int +\/\/ required without a default: check the value existing rows get/);
		expect(code).toMatch(/level +Int +@default\(1\)\n/);
	});
});

describe("what counts as present", () => {
	it("keeps a field with the same name or the same column, whatever its type", async () => {
		const existing = [
			"model User {",
			"  id     String  @id",
			"  flag   String  @ignore",
			'  mapped Boolean @map("other_flag")',
			"}",
			"",
		].join("\n");
		const schema = tables({
			...flag,
			otherFlag: { type: "boolean", fieldName: "other_flag" },
		});
		expect(await merge(existing, schema)).toBe(existing);
	});

	it("counts the fields a mixin provides", async () => {
		const existing = "model mixin Flags { flag Boolean }\nmodel User { id String @id +Flags }\n";
		expect(await merge(existing, tables(flag))).toBe(existing);
	});

	it("does not bring back a relation or an index of a field that was there", async () => {
		const existing = "model User {\n  id String @id\n  parentId String?\n}\n";
		const schema = tables({
			parentId: {
				type: "string",
				required: false,
				index: true,
				references: { model: "user", field: "id" },
			},
		});
		expect(await merge(existing, schema)).toBe(existing);
	});
});

describe("relations, indexes and enums that come with new fields", () => {
	const team: BetterAuthDBSchema = { team: { modelName: "team", fields: {} } };
	const teamId: Fields = {
		teamId: { type: "string", required: false, references: { model: "team", field: "id" } },
	};

	it("adds both sides, whether each model exists or not", async () => {
		const existing = "model User {\n  id String @id\n}\n";
		const absent = await merge(existing, tables(teamId, team));
		expect(absent).toMatch(/team +Team\? +@relation\(fields: \[teamId\], references: \[id\], onDelete: Cascade\)/);
		expect(absent).toMatch(/model Team \{[^}]*users User\[\]/);
		const present = await merge(`${existing}model Team {\n  id Uuid @id\n}\n`, tables(teamId, team));
		// The foreign key takes the type of the column it references.
		expect(present).toMatch(/teamId Uuid\?/);
		expect(present).toMatch(/model Team \{\n  id Uuid @id\n  users User\[\]\n\}/);
	});

	it("gives a relation another name when the user's own field has it", async () => {
		const code = await merge(
			"model User {\n  id String @id\n  team String\n}\nmodel Team {\n  id String @id\n  users Json\n}\n",
			tables(teamId, team),
		);
		expect(code).toMatch(/teamRef +Team\?/);
		expect(code).toMatch(/users_teamId +User\[\]/);
	});

	it("names a second relation between the same models", async () => {
		const code = await merge(
			[
				"model User {",
				"  id String @id",
				"  owned Team[] @relation(\"owner\")",
				"}",
				"model Team {",
				"  id String @id",
				"  ownerId String",
				'  owner User @relation("owner", fields: [ownerId], references: [id])',
				"}",
				"",
			].join("\n"),
			tables(teamId, team),
		);
		expect(code).toMatch(/team +Team\? +@relation\("User_teamId", fields/);
		expect(code).toMatch(/users +User\[\] +@relation\("User_teamId"\)/);
	});

	it("refuses when a second relation makes an unnamed one ambiguous", async () => {
		const existing = [
			"model User {",
			"  id String @id",
			"  mainId String",
			"  main Team @relation(fields: [mainId], references: [id])",
			"}",
			"model Team {",
			"  id String @id",
			"  mains User[]",
			"}",
		].join("\n");
		await expect(merge(existing, tables(teamId, team))).rejects.toThrow(
			/Team\.mains: @relation\("User_main"\)\n +User\.main: @relation\("User_main", …\)/,
		);
	});

	it("indexes new fields under the names the block uses", async () => {
		const schema: BetterAuthDBSchema = {
			user: {
				modelName: "user",
				fields: { ...flag, org: { type: "string" }, old: { type: "string", index: true } },
				indexes: [
					{ fields: ["org", "flag"], unique: true, name: "org_flag" },
					{ fields: ["org", "old"] },
				],
			},
		};
		const code = await merge(
			'model User {\n  id String @id\n  company String @map("org")\n  old String\n}\n',
			schema,
		);
		expect(code).toContain('\n\n  @@unique([company, flag], map: "org_flag")\n}');
		expect(code).not.toContain("@@index");
	});

	const status: Fields = {
		status: { type: ["on", "off"], required: true, defaultValue: "on" },
	};

	it("adds the enum a new field needs, or uses the file's own", async () => {
		const model = "model User {\n  id String @id\n}\n";
		expect(await merge(model, tables(status))).toMatch(/enum UserStatus \{\n  @@type/);
		const own = 'enum UserStatus { @@type("pg/text@1") Yes = "on" No = "off" Maybe = "?" }\n';
		const code = await merge(own + model, tables(status));
		expect(code).toMatch(/status UserStatus @default\(Yes\)/);
		expect(code.match(/enum /g)).toHaveLength(1);
	});

	it("refuses an enum of that name with other values, naming what it lacks", async () => {
		await expect(
			merge('enum UserStatus { on = "on" }\nmodel User { id String @id }', tables(status)),
		).rejects.toThrow(/enum UserStatus: .*\n +off = "off"/);
	});
});

describe("what is left to the user", () => {
	it.each([
		["an unknown mixin", "model User { id String @id +Shared }", /\+Shared/],
		["a variant", "model User { id String @id @@base(Person, \"user\") }", /@@base/],
		["two models of one name", "model User { id String @id }\nmodel User { id String @id }", /twice/],
	])("%s", async (_, existing, reason) => {
		const attempt = merge(existing, tables(flag));
		await expect(attempt).rejects.toThrow(reason);
		await expect(attempt).rejects.toThrow(/\n  flag Boolean\?/);
	});

	it("a different primary key", async () => {
		await expect(merge("model User { key Int @id }", tables({}))).rejects.toThrow(
			/another primary key[^]*\n  id String @id/,
		);
	});

	it("a relation where Better Auth stores a value", async () => {
		await expect(
			merge("model User { id String @id flag Todo }\nmodel Todo { id Int @id }", {
				...tables(flag),
				todo: { modelName: "todo", fields: {} },
			}),
		).rejects.toThrow(/flag is a relation/);
	});

	it.each([
		["model User { id String @id", /line 1/],
		['model User {\n  id String @default("x)\n}', /line 2.*unterminated string/],
		["model User { id String @id( }", /line 1/],
		["/* model", /unterminated comment/],
	])("a file it cannot read: %s", async (existing, message) => {
		await expect(merge(existing, tables(flag))).rejects.toThrow(message);
	});
});
