import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BetterAuthDBSchema } from "@better-auth/core/db";
import { createControlStack } from "@prisma/orm-mongo/components/control";
import { defineConfig } from "@prisma/orm-mongo/config";
import { getAuthTables } from "better-auth/db";
import { afterAll, describe, expect, it } from "vitest";
import { createPrisma8Schema, generateContractPrisma } from "./schema-generator";
import { generateContractTypeScript } from "./typescript-contract-generator";

/**
 * The MongoDB contract generators. Besides string checks, both outputs are
 * fed to the real Prisma 8 Mongo toolchain — the PSL through the Mongo PSL
 * interpreter `prisma contract emit` uses, the TypeScript through `tsc` and
 * `defineContract` — since a plausible-looking contract Prisma rejects is
 * what `toContain` cannot catch.
 */
const directory = join(process.cwd(), "node_modules", ".contract-check-mongo");
mkdirSync(directory, { recursive: true });
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const pluginTables = (): BetterAuthDBSchema =>
	getAuthTables({
		plugins: [
			{
				id: "mongo-shapes",
				schema: {
					thing: {
						fields: {
							tags: { type: "string[]", required: false },
							nums: { type: "number[]" },
							meta: { type: "json", required: false },
							big: { type: "number", bigint: true, required: false },
							flag: { type: "boolean", defaultValue: false },
							handle: { type: "string", unique: true, required: false },
							ownerId: { type: "string", references: { model: "user", field: "id" }, index: true },
							otherId: {
								type: "string",
								required: false,
								references: { model: "user", field: "id", onDelete: "set null" },
							},
						},
					},
				},
			},
		],
	} as never);

/** Interprets a Mongo PSL contract exactly as `prisma contract emit` does. */
async function interpretPsl(code: string): Promise<any> {
	const path = join(directory, `contract-${Math.random().toString(36).slice(2)}.prisma`);
	writeFileSync(path, code, "utf8");
	const config: any = defineConfig({ contract: path });
	const stack: any = createControlStack(config);
	const result = await config.contract.source.load({
		composedExtensions: stack.extensions.map((pack: { id: string }) => pack.id),
		composedExtensionContracts: stack.extensionContracts,
		authoringContributions: stack.authoringContributions,
		pslDiagnostics: stack.family?.pslDiagnostics,
		codecLookup: stack.codecLookup,
		controlMutationDefaults: stack.controlMutationDefaults,
		generatorFunctions: stack.generatorFunctions,
		dataTypes: stack.dataTypes,
		resolvedInputs: [path],
		capabilities: stack.capabilities,
		defaultNamespaceId: stack.target.defaultNamespaceId,
	});
	if (!result.ok) throw new Error(JSON.stringify(result.failure.diagnostics.map((d: any) => d.message)));
	return result.value;
}

const codecsOf = (contract: any, model: string) =>
	Object.fromEntries(
		Object.entries<any>(contract.domain.namespaces.__unbound__.models[model].fields).map(([name, field]) => [
			name,
			`${field.type.codecId}${field.nullable ? "?" : ""}${field.many ? "[]" : ""}`,
		]),
	);

describe("generateContractPrisma — mongodb", () => {
	it("stores ObjectId ids under _id, with ObjectId foreign keys, and no SQL-only attributes", async () => {
		const code = generateContractPrisma({ tables: pluginTables(), provider: "mongodb" });
		expect(code).toMatch(/^ {2}id +ObjectId +@id @map\("_id"\)/m);
		expect(code).toMatch(/^ {2}userId +ObjectId$/m);
		expect(code).toContain("@relation(fields: [userId], references: [id])");
		expect(code).not.toContain("onDelete");
		expect(code).not.toContain("@default");
		expect(code).toMatch(/^ {2}tags +String\[\]\?$/m);
		expect(code).toMatch(/^ {2}big +BigInt\(as: number\)\?$/m);

		const contract = await interpretPsl(code);
		// The ORM root is the collection name, which the adapter reads as `db.orm.<model>`.
		expect(Object.keys(contract.roots)).toEqual(["user", "session", "account", "verification", "thing"]);
		expect(contract.domain.namespaces.__unbound__.models.User.storage.fields.id).toEqual({ field: "_id" });
		expect(codecsOf(contract, "Thing")).toEqual({
			id: "mongo/objectId@1",
			tags: "mongo/string@1?[]",
			nums: "mongo/int32@1[]",
			meta: "mongo/json@1?",
			big: "mongo/int64Number@1?",
			flag: "mongo/bool@1",
			handle: "mongo/string@1?",
			ownerId: "mongo/objectId@1",
			otherId: "mongo/objectId@1?",
		});
	}, 30_000);

	it("uses String ids when Better Auth's ids are not ObjectIds (useStringId)", async () => {
		const code = generateContractPrisma({ tables: pluginTables(), provider: "mongodb", useStringId: true });
		const contract = await interpretPsl(code);
		expect(codecsOf(contract, "Session")).toMatchObject({ id: "mongo/string@1", userId: "mongo/string@1" });
	}, 30_000);

	it("declines to auto-merge into an existing Mongo TypeScript contract, handing back a paste snippet", async () => {
		await expect(
			createPrisma8Schema({
				tables: pluginTables(),
				provider: "mongodb",
				mode: "typescript",
				file: "prisma/contract.ts",
				existingSchema: 'export const contract = defineContract({}, ({ model }) => ({ models: { User: model("User", {}) } }));',
			}),
		).rejects.toThrow(/MongoDB contracts are not merged automatically[\s\S]*Session: model\("Session"/);
	});
});

describe("generateContractTypeScript — mongodb", () => {
	it("compiles and builds a contract matching the PSL one", async () => {
		const code = generateContractTypeScript({ tables: pluginTables(), provider: "mongodb" });
		expect(code).toContain('import { defineContract } from "@prisma/orm-mongo/contract-builder";');
		expect(code).toContain('id: field.scalar(type.ObjectId()).mongo({ field: "_id" })');
		expect(code).toContain("index({ handle: 1 }, { unique: true })");

		const path = join(directory, "contract.ts");
		writeFileSync(path, code, "utf8");
		execFileSync(
			process.execPath,
			[
				join(process.cwd(), "node_modules", "typescript", "bin", "tsc"),
				"--ignoreConfig",
				"--noEmit",
				"--strict",
				"--target",
				"ES2022",
				"--module",
				"ESNext",
				"--moduleResolution",
				"Bundler",
				"--skipLibCheck",
				path,
			],
			{ stdio: "pipe", encoding: "utf8" },
		);
		const { contract } = await import(/* @vite-ignore */ path);
		const fromPsl = await interpretPsl(generateContractPrisma({ tables: pluginTables(), provider: "mongodb" }));
		expect(contract.roots).toEqual(fromPsl.roots);
		for (const model of ["User", "Session", "Account", "Verification", "Thing"]) {
			expect(codecsOf(contract, model)).toEqual(codecsOf(fromPsl, model));
		}
		const thingIndexes = contract.storage.namespaces.__unbound__.entries.collection.thing.indexes;
		expect(thingIndexes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ keys: [{ field: "handle", direction: 1 }], unique: true }),
				expect.objectContaining({ keys: [{ field: "ownerId", direction: 1 }] }),
			]),
		);
	}, 60_000);
});
