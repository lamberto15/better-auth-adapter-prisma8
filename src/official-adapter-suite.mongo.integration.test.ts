import { afterAll, describe, it } from "vitest";

/**
 * Better Auth's official adapter conformance suite
 * (`@better-auth/test-utils/adapter`) against a real MongoDB through the real
 * `@prisma/orm-mongo` runtime — the Mongo twin of
 * `official-adapter-suite.integration.test.ts`. No mocks.
 *
 * The fixture builds a Mongo contract from `getAuthTables(options)` and
 * applies it with Prisma's own `db init` (collections, `$jsonSchema`
 * validators, unique indexes), rebuilding both whenever the resolved schema
 * changes mid-run.
 *
 * Two of the package's suites are left out, both for the same reason Better
 * Auth's own `mongodbAdapter` cannot run them:
 * - `transactionsTestSuite`: Prisma 8's Mongo client has no
 *   `db.transaction(...)`, so the adapter reports no transaction support and
 *   the suite's only test skips itself.
 * - `numberIdTestSuite`: MongoDB has no sequences; the adapter declares
 *   `supportsNumericIds: false`, and Better Auth refuses `generateId:
 *   "serial"` against it before any test runs.
 *
 * Opt-in: set `LIVE_MONGO_URL` (a replica set is not required). Skipped
 * otherwise.
 */
const URL = process.env["LIVE_MONGO_URL"];

describe.skipIf(!URL)("OFFICIAL @better-auth/test-utils adapter conformance suite, against LIVE MongoDB", () => {
	it("placeholder — the real suite is registered at module scope below when LIVE_MONGO_URL is set", () => {
		// See the Postgres suite: `execute()` must register at module scope.
	});
});

if (URL) {
	await runLiveSuite(URL);
}

async function runLiveSuite(url: string) {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { MongoClient } = await import("mongodb");
	const { defineContract } = await import("@prisma/orm-mongo/contract-builder");
	const { createMongoControlClient } = await import("@prisma/orm-mongo/control");
	const { default: mongo } = await import("@prisma/orm-mongo/runtime");
	const {
		testAdapter,
		normalTestSuite,
		caseInsensitiveTestSuite,
		uuidTestSuite,
		joinsTestSuite,
		authFlowTestSuite,
	} = await import("@better-auth/test-utils/adapter");
	const { prisma8Adapter } = await import("./prisma8-adapter");
	const { getAuthTables } = await import("better-auth/db");

	/** ObjectId ids by default; `generateId: "uuid"` produces strings the ObjectId codec refuses. */
	const idTypeFor = (options: any) =>
		options?.advanced?.database?.generateId === "uuid" ? "String" : "ObjectId";

	/** The contract field key is the column name, as in the generators and the Postgres fixture. */
	const columnOf = (key: string, field: any): string => field.fieldName ?? key;

	const buildContract = (tables: Record<string, any>, idType: "String" | "ObjectId") =>
		defineContract({}, ({ field, model, type, index }: any) => {
			const scalarFor = (attribute: any): any => {
				if (attribute.references?.field === "id") return field.scalar(type[idType]());
				if (attribute.references) {
					const target = tables[attribute.references.model]?.fields[attribute.references.field];
					if (target) return scalarFor(target);
				}
				if (Array.isArray(attribute.type)) return field.scalar(type.String());
				switch (attribute.type) {
					case "string":
						return field.scalar(type.String());
					case "number":
						return attribute.bigint ? field.scalar(type.BigInt({ as: "number" })) : field.scalar(type.Int());
					case "boolean":
						return field.scalar(type.Boolean());
					case "date":
						return field.scalar(type.DateTime());
					case "json":
						return field.scalar(type.Json());
					case "string[]":
						return field.scalar(type.String()).many();
					case "number[]":
						return field.scalar(type.Int()).many();
					default:
						throw new Error(`Unsupported Better Auth field type: ${String(attribute.type)}`);
				}
			};

			const models: Record<string, any> = {};
			for (const table of Object.values<any>(tables)) {
				const fields: Record<string, any> = { id: field.scalar(type[idType]()).mongo({ field: "_id" }) };
				const indexes: any[] = [];
				for (const [key, attribute] of Object.entries<any>(table.fields)) {
					const column = columnOf(key, attribute);
					// `!required`, matching the Postgres fixture and `fingerprintOf`.
					fields[column] = attribute.required ? scalarFor(attribute) : scalarFor(attribute).optional();
					if (attribute.unique) indexes.push(index({ [column]: 1 }, { unique: true }));
				}
				for (const tableIndex of table.indexes ?? []) {
					const keys = Object.fromEntries(
						tableIndex.fields.map((f: string) => [columnOf(f, table.fields[f] ?? {}), 1]),
					);
					indexes.push(index(keys, { unique: !!tableIndex.unique }));
				}
				const name = table.modelName[0].toUpperCase() + table.modelName.slice(1);
				models[name] = model(name, { collection: table.modelName, fields, indexes });
			}
			return { models };
		});

	const raw = new MongoClient(url);
	try {
		await raw.connect();
		await raw.db().command({ ping: 1 });
	} catch (error) {
		throw new Error(
			`LIVE_MONGO_URL is set, but MongoDB could not be reached: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}

	type Db = ReturnType<typeof mongo>;
	let activeDb: Db | null = null;
	let activeFingerprint: string | null = null;

	const fingerprintOf = (tables: Record<string, any>, idType: string) =>
		`${idType}:${JSON.stringify(
			Object.values(tables).map((t: any) => [
				t.modelName,
				Object.entries<any>(t.fields).map(([k, f]) => [columnOf(k, f), String(f.type), !!f.required, !!f.unique, f.references?.model ?? null]),
				t.indexes ?? [],
			]),
		)}`;

	/** Point the ORM client at the resolved schema; never touches the database (see the Postgres fixture). */
	const syncClient = async (tables: Record<string, any>, idType: "String" | "ObjectId") => {
		const fingerprint = fingerprintOf(tables, idType);
		if (fingerprint === activeFingerprint && activeDb) return;
		const previous = activeDb;
		activeDb = mongo({ contract: buildContract(tables, idType), url } as any) as Db;
		activeFingerprint = fingerprint;
		if (previous) await previous.close();
	};

	const { execute } = await testAdapter({
		adapter: async (options: any) => {
			await syncClient(getAuthTables(options), idTypeFor(options));
			return (resolved: any) => prisma8Adapter(activeDb as any, { provider: "mongodb" })(resolved) as any;
		},
		runMigrations: async (options: any) => {
			const tables = getAuthTables(options);
			const idType = idTypeFor(options);
			await raw.db().dropDatabase();
			// Prisma's own `db init`: creates each collection with its validator
			// and indexes — what an application gets from `prisma db init`.
			const control = createMongoControlClient({ connection: url });
			try {
				const result: any = await control.dbInit({
					contract: buildContract(tables, idType),
					mode: "apply",
					connection: url,
					migrationsDir: mkdtempSync(join(tmpdir(), "prisma8-mongo-")),
					invocation: {} as any,
				});
				if (!result.ok) throw new Error(`db init failed: ${JSON.stringify(result.failure ?? result)}`);
			} finally {
				await control.close();
			}
			await syncClient(tables, idType);
		},
		// Better Auth's default ids on this adapter are ObjectId hex strings.
		customIdGenerator: () => {
			const seconds = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0");
			return seconds + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
		},
		tests: [normalTestSuite(), caseInsensitiveTestSuite(), uuidTestSuite(), joinsTestSuite(), authFlowTestSuite()],
	});

	afterAll(async () => {
		await activeDb?.close();
		await raw.close();
	});

	execute();
}
