import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BetterAuthOptions } from "@better-auth/core";
import { describe, expect, it } from "vitest";
import { prisma8Adapter } from "./prisma8-adapter";
import type { PrismaNextDb } from "./prisma8-adapter";

/**
 * Offline checks of the MongoDB lane's query building against a recording
 * fake of `db.orm.<collection>`. The filters are the real
 * `@prisma/orm-mongo` filter classes; the live behaviour is covered by
 * `official-adapter-suite.mongo.integration.test.ts`.
 */
function recordingDb(result: Record<string, unknown> | null) {
	const log = { filters: [] as any[], terminal: "", updateOps: undefined as unknown, limit: undefined as unknown };
	const chain: any = {
		where: (filter: unknown) => (log.filters.push(filter), chain),
		select: () => chain,
		orderBy: () => chain,
		limit: (n: number) => ((log.limit = n), chain),
		offset: () => chain,
		all: async () => ((log.terminal = "all"), result ? [result] : []),
		first: async () => ((log.terminal = "first"), result),
		deleteFirst: async () => ((log.terminal = "deleteFirst"), result),
		updateFirst: async (arg: unknown) => {
			log.terminal = "updateFirst";
			const accessor = new Proxy({}, {
				get: (_target, field) => ({
					inc: (value: unknown) => ({ op: "$inc", field, value }),
					set: (value: unknown) => ({ op: "$set", field, value }),
				}),
			});
			log.updateOps = typeof arg === "function" ? arg(accessor) : arg;
			return result;
		},
	};
	const objectId = { type: { codecId: "mongo/objectId@1" } };
	const db: PrismaNextDb = {
		orm: { user: chain, session: chain, verification: chain },
		contract: {
			roots: { user: { namespace: "ns", model: "User" }, session: { namespace: "ns", model: "Session" } },
			domain: { namespaces: { ns: { models: { User: { fields: { id: objectId } }, Session: { fields: { id: objectId, userId: objectId } } } } } },
		},
	} as PrismaNextDb;
	return { db, log };
}

const adapterFor = (db: PrismaNextDb) => prisma8Adapter(db, { provider: "mongodb" })({});

describe("prisma8Adapter — MongoDB", () => {
	it("refuses transaction: true, since Prisma 8's Mongo client has no db.transaction", () => {
		const { db } = recordingDb(null);
		expect(() => prisma8Adapter(db, { provider: "mongodb", transaction: true })).toThrow(/not on MongoDB/);
	});

	it("matches nothing, instead of throwing, for an id the ObjectId codec cannot encode", async () => {
		const { db, log } = recordingDb(null);
		await expect(adapterFor(db).findOne({ model: "user", where: [{ field: "id", value: "100000" }] })).resolves.toBeNull();
		expect(log.filters[0]).toMatchObject({ field: "id", op: "$in", value: [] });
	});

	it("drops unencodable ids from an `in` list but keeps the valid ones", async () => {
		const { db, log } = recordingDb(null);
		const valid = "65a1b2c3d4e5f60718293a4b";
		await adapterFor(db).findMany({ model: "session", where: [{ field: "userId", operator: "in", value: ["nope", valid] }] });
		expect(log.filters[0]).toMatchObject({ field: "userId", op: "$in", value: [valid] });
	});

	it("compares case-insensitively with an escaped, end-anchored regex — never as a pattern", async () => {
		const { db, log } = recordingDb(null);
		await adapterFor(db).findOne({ model: "user", where: [{ field: "email", value: "A.b+c@x.com", mode: "insensitive" }] });
		const regex = log.filters[0].value as RegExp;
		expect(log.filters[0].op).toBe("$regex");
		expect(regex.flags).toBe("i");
		expect(regex.test("a.b+c@X.com")).toBe(true);
		expect(regex.test("aXb+c@x.com")).toBe(false);
		expect(regex.test("a.b+c@x.com\n")).toBe(false);
	});

	it("treats contains / starts_with / ends_with values literally", async () => {
		const { db, log } = recordingDb(null);
		const adapter = adapterFor(db);
		await adapter.findMany({ model: "user", where: [{ field: "name", operator: "contains", value: "a.*" }] });
		await adapter.findMany({ model: "user", where: [{ field: "name", operator: "starts_with", value: "(x" }] });
		await adapter.findMany({ model: "user", where: [{ field: "name", operator: "ends_with", value: "$" }] });
		const [contains, startsWith, endsWith] = log.filters.map((f) => f.value as RegExp);
		expect(contains!.test("xxa.*yy")).toBe(true);
		expect(contains!.test("abbb")).toBe(false);
		expect(startsWith!.test("(xyz")).toBe(true);
		expect(startsWith!.test("a(x")).toBe(false);
		expect(endsWith!.test("cost $")).toBe(true);
		expect(endsWith!.test("$ cost")).toBe(false);
		expect(contains!.flags).toBe("");
	});

	it("consumeOne is a single atomic findOneAndDelete (`.deleteFirst()`), returning the row", async () => {
		const row = { id: "65a1b2c3d4e5f60718293a4b", identifier: "i", value: "v", expiresAt: new Date(), createdAt: new Date(), updatedAt: new Date() };
		const { db, log } = recordingDb(row);
		const consumed = await adapterFor(db).consumeOne({ model: "verification", where: [{ field: "identifier", value: "i" }] });
		expect(log.terminal).toBe("deleteFirst");
		expect(consumed).toMatchObject({ identifier: "i" });
	});

	it("incrementOne is a single atomic findOneAndUpdate with $inc and $set", async () => {
		const row = { id: "65a1b2c3d4e5f60718293a4b", identifier: "i", value: "v", expiresAt: new Date(), createdAt: new Date(), updatedAt: new Date() };
		const { db, log } = recordingDb(row);
		await adapterFor(db).incrementOne({
			model: "verification",
			where: [{ field: "identifier", value: "i" }],
			increment: { value: 1 } as never,
			set: { identifier: "j" },
		});
		expect(log.terminal).toBe("updateFirst");
		expect(log.updateOps).toEqual(
			expect.arrayContaining([
				{ op: "$inc", field: "value", value: 1 },
				{ op: "$set", field: "identifier", value: "j" },
			]),
		);
	});

	it("findMany with limit 0 returns no rows without querying (Mongo reads limit(0) as unlimited)", async () => {
		const { db, log } = recordingDb({ id: "65a1b2c3d4e5f60718293a4b" });
		await expect(adapterFor(db).findMany({ model: "user", limit: 0 })).resolves.toEqual([]);
		expect(log.terminal).toBe("");
	});

	it("createSchema emits ObjectId ids by default and String ids for uuid / custom generators", async () => {
		const file = join(await mkdtemp(join(tmpdir(), "prisma8-mongo-")), "contract.prisma");
		const generate = async (options: BetterAuthOptions) =>
			(await prisma8Adapter(recordingDb(null).db, { provider: "mongodb" })(options).createSchema!(options, file)).code;
		expect(await generate({})).toMatch(/^ {2}id +ObjectId +@id @map\("_id"\)/m);
		expect(await generate({ advanced: { database: { generateId: "uuid" } } })).toMatch(/^ {2}id +String +@id @map\("_id"\)/m);
		expect(await generate({ advanced: { database: { generateId: () => "x" } } })).toMatch(/^ {2}id +String +@id @map\("_id"\)/m);
	});

	it("names the collection it could not find on db.orm", async () => {
		const { db } = recordingDb(null);
		await expect(adapterFor(db).findOne({ model: "account", where: [{ field: "id", value: "x" }] })).rejects.toThrow(
			/Collection 'account' does not exist on db\.orm \(available: user, session, verification\)/,
		);
	});
});
