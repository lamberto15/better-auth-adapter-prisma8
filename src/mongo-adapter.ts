import type { BetterAuthOptions } from "@better-auth/core";
import type {
	AdapterFactoryCustomizeAdapterCreator,
	DBAdapter,
	DBAdapterFactoryConfig,
	JoinConfig,
	Where,
} from "@better-auth/core/db/adapter";
import { createAdapterFactory } from "@better-auth/core/db/adapter";
import { BetterAuthError } from "@better-auth/core/error";
import type { MongoFilterExpr } from "@prisma/orm-mongo/query-ast/execution";
import { registerContractCheck } from "./contract-check";
import type { Prisma8AdapterConfig, PrismaNextDb } from "./prisma8-adapter";

/**
 * The MongoDB lane of `prisma8Adapter`, for a client built by
 * `mongo<Contract>(...)` from `@prisma/orm-mongo/runtime`.
 *
 * Kept apart from the SQL lane because almost nothing carries over: Mongo
 * collections hang straight off `db.orm` (`db.orm.user`, keyed by collection
 * name — no schema namespace), filters are `MongoFilterExpr` objects rather
 * than field-proxy callbacks, there is no `aggregate`, and there is no
 * `db.transaction`. What Mongo does have is atomic single-document writes:
 * the ORM's `update()` is `findOneAndUpdate` and `delete()` is
 * `findOneAndDelete`, so `consumeOne` / `incrementOne` need no transaction to
 * be race-free — `$inc` and the delete happen inside one server-side
 * operation.
 */

/** The slice of a Prisma 8 Mongo ORM collection this adapter uses. */
interface MongoOrmCollection {
	where(filter: MongoFilterExpr): MongoOrmCollection;
	select(...fields: string[]): MongoOrmCollection;
	orderBy(spec: Record<string, 1 | -1>): MongoOrmCollection;
	limit(count: number): MongoOrmCollection;
	offset(count: number): MongoOrmCollection;
	all(): PromiseLike<Record<string, unknown>[]>;
	first(): Promise<Record<string, unknown> | null>;
	create(data: Record<string, unknown>): Promise<Record<string, unknown>>;
	updateFirst(
		data: Record<string, unknown> | ((fields: MongoFieldAccessor) => unknown[]),
	): Promise<Record<string, unknown> | null>;
	updateAndCount(data: Record<string, unknown>): Promise<number>;
	deleteFirst(): Promise<Record<string, unknown> | null>;
	deleteAndCount(): Promise<number>;
}

type MongoFieldAccessor = Record<
	string,
	{ inc(value: number): unknown; set(value: unknown): unknown }
>;

interface MongoContractShape {
	roots?: Record<string, { namespace: string; model: string }>;
	domain?: {
		namespaces?: Record<
			string,
			{ models?: Record<string, { fields?: Record<string, { type?: { codecId?: string } }> }> }
		>;
	};
}

// Loaded on first use, not at import: Postgres users never install
// `@prisma/orm-mongo`, and this module is imported unconditionally.
type MongoAst = typeof import("@prisma/orm-mongo/query-ast/execution");
let mongoAst: Promise<MongoAst> | undefined;
const loadMongoAst = () => (mongoAst ??= import("@prisma/orm-mongo/query-ast/execution"));

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/**
 * A fresh ObjectId as Better Auth's own `mongodbAdapter` mints it
 * (`new ObjectId().toString()`): 4 bytes of seconds since the epoch, then 8
 * random bytes. Written out rather than importing `bson`, which this package
 * does not depend on.
 */
function objectIdHex(): string {
	const seconds = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0");
	const random = crypto.getRandomValues(new Uint8Array(8));
	return seconds + Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Escape a value so `$regex` matches it literally — Better Auth's `contains` & co. are not patterns. */
function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// `$` also matches before a trailing newline in PCRE, so an "ends with" or
// insensitive "equals" anchored with `$` would let `admin\n` match `admin`.
// `(?![\s\S])` is "end of input" in both JS and MongoDB's PCRE.
const END = "(?![\\s\\S])";

export const prisma8MongoAdapter = (db: PrismaNextDb, config: Prisma8AdapterConfig) => {
	const contract = (db as { contract?: MongoContractShape }).contract;

	const collectionFor = (model: string): MongoOrmCollection => {
		const roots = db.orm as Record<string, MongoOrmCollection | undefined> | null | undefined;
		const collection = roots?.[model];
		if (!collection) {
			const available = Object.keys(roots ?? {}).join(", ") || "none";
			throw new BetterAuthError(
				`Collection '${model}' does not exist on db.orm (available: ${available}). Prisma 8 addresses MongoDB models by collection name (db.orm.<collection>) — map the model to the collection Better Auth uses (@@map("${model}")) and run 'prisma contract emit'.`,
			);
		}
		return collection;
	};

	/** Whether the contract stores `field` of `model` with the ObjectId codec, which refuses anything but 24 hex digits. */
	const isObjectIdField = (model: string, field: string): boolean => {
		const root = contract?.roots?.[model];
		if (!root) return false;
		const codecId =
			contract?.domain?.namespaces?.[root.namespace]?.models?.[root.model]?.fields?.[field]?.type
				?.codecId;
		return codecId === "mongo/objectId@1";
	};

	const createCustomAdapter =
		(): AdapterFactoryCustomizeAdapterCreator =>
		({ getFieldName, options: authOptions }) => {
			const buildFilter = async (
				model: string,
				where: Where[] | undefined,
			): Promise<MongoFilterExpr | undefined> => {
				if (!where || where.length === 0) return undefined;
				const { MongoFieldFilter: F, MongoAndExpr, MongoOrExpr, MongoNotExpr } = await loadMongoAst();
				const never = (field: string) => F.in(field, []);
				const always = (field: string) => F.nin(field, []);
				const regex = (field: string, pattern: string, insensitive: boolean) =>
					// A RegExp reaches the driver as a BSON regex, flags included.
					F.of(field, "$regex", new RegExp(pattern, insensitive ? "i" : "") as never);

				const single = (clause: Where): MongoFilterExpr => {
					const field = getFieldName({ model, field: clause.field });
					const operator = clause.operator ?? "eq";
					const objectId = isObjectIdField(model, field);
					// Mirrors Better Auth's mongodbAdapter: ids and id references
					// are never compared case-insensitively.
					const insensitive =
						clause.mode === "insensitive" &&
						!objectId &&
						(typeof clause.value === "string" ||
							(Array.isArray(clause.value) && clause.value.every((v) => typeof v === "string")));
					// A string the ObjectId codec cannot encode (e.g. a probe for
					// id "100000") can never equal a stored ObjectId. The codec
					// would throw on it, so drop it here — the same outcome as
					// Better Auth's mongodbAdapter, which compares it as a plain
					// string and matches nothing.
					const encodable = (v: unknown) => !objectId || typeof v !== "string" || OBJECT_ID_HEX.test(v);
					const exact = (v: string) => regex(field, `^${escapeRegex(v)}${END}`, true);
					const value = clause.value as never;

					switch (operator) {
						case "eq":
							if (insensitive) return exact(value);
							return encodable(value) ? F.eq(field, value) : never(field);
						case "ne":
							if (insensitive) return new MongoNotExpr(exact(value));
							return encodable(value) ? F.neq(field, value) : always(field);
						case "lt":
							return F.lt(field, value);
						case "lte":
							return F.lte(field, value);
						case "gt":
							return F.gt(field, value);
						case "gte":
							return F.gte(field, value);
						case "in":
						case "not_in": {
							if (!Array.isArray(clause.value)) {
								throw new BetterAuthError(
									`[prisma8] The '${operator}' operator on ${model}.${clause.field} requires an array value, received ${typeof clause.value}.`,
								);
							}
							if (insensitive) {
								const anyOf = clause.value.length === 0 ? never(field) : MongoOrExpr.of((clause.value as string[]).map(exact));
								return operator === "in" ? anyOf : new MongoNotExpr(anyOf);
							}
							const values = clause.value.filter(encodable);
							return operator === "in" ? F.in(field, values) : F.nin(field, values);
						}
						case "contains":
						case "starts_with":
						case "ends_with": {
							if (typeof clause.value !== "string") {
								throw new BetterAuthError(
									`[prisma8] The '${operator}' operator on ${model}.${clause.field} requires a string value, received ${typeof clause.value}.`,
								);
							}
							const literal = escapeRegex(clause.value);
							const pattern =
								operator === "contains" ? literal : operator === "starts_with" ? `^${literal}` : `${literal}${END}`;
							return regex(field, pattern, clause.mode === "insensitive");
						}
						default:
							throw new BetterAuthError(`Unsupported where operator: ${operator}`);
					}
				};

				// Same composition as the SQL lane (see `buildPredicate` in
				// prisma8-adapter.ts): every AND clause is required, and the OR
				// clauses form one alternative group ANDed onto them.
				const and: MongoFilterExpr[] = [];
				const or: MongoFilterExpr[] = [];
				for (const clause of where) (clause.connector === "OR" ? or : and).push(single(clause));
				if (or.length > 0) and.push(or.length === 1 ? or[0]! : MongoOrExpr.of(or));
				return and.length === 1 ? and[0]! : MongoAndExpr.of(and);
			};

			const query = async (model: string, where: Where[] | undefined) => {
				const collection = collectionFor(model);
				const filter = await buildFilter(model, where);
				return filter ? collection.where(filter) : collection;
			};

			/** Bulk writes require a `.where()` on Mongo; an empty Better Auth `where` means every document. */
			const queryForWrite = async (model: string, where: Where[] | undefined) => {
				const filter = await buildFilter(model, where);
				return collectionFor(model).where(filter ?? (await loadMongoAst()).MongoFieldFilter.nin("id", []));
			};

			const toFieldNames = (model: string, select: readonly string[]) =>
				select.map((field) => getFieldName({ model, field }));

			/** `Date` keys compare by time, everything else by value — see `joinKeyOf` in prisma8-adapter.ts. */
			const joinKeyOf = (value: unknown): unknown => (value instanceof Date ? value.getTime() : value);

			/** Batched join resolution: one `$in` query per joined model, grouped back onto the base rows here. */
			const loadJoins = async (rows: Record<string, unknown>[], join: JoinConfig): Promise<void> => {
				if (rows.length === 0) return;
				const { MongoFieldFilter: F } = await loadMongoAst();
				for (const [joinModel, joinConfig] of Object.entries(join)) {
					const { from, to } = joinConfig.on;
					const isOneToOne = joinConfig.relation === "one-to-one";
					const limit = joinConfig.limit ?? 100;
					const objectId = isObjectIdField(joinModel, to);
					const values = new Map<unknown, unknown>();
					for (const row of rows) {
						const value = row[from];
						if (value === null || value === undefined) continue;
						if (objectId && typeof value === "string" && !OBJECT_ID_HEX.test(value)) continue;
						values.set(joinKeyOf(value), value);
					}
					const grouped = new Map<unknown, Record<string, unknown>[]>();
					if (values.size > 0) {
						const related = await collectionFor(joinModel).where(F.in(to, [...values.values()] as never)).all();
						for (const match of related) {
							const key = joinKeyOf(match[to]);
							grouped.set(key, [...(grouped.get(key) ?? []), match]);
						}
					}
					for (const row of rows) {
						const matches = grouped.get(joinKeyOf(row[from])) ?? [];
						row[joinModel] = isOneToOne ? (matches[0] ?? null) : matches.slice(0, limit);
					}
				}
			};

			return {
				async create<T extends Record<string, any>>({ model, data, select }: { model: string; data: T; select?: string[] | undefined }) {
					const created = await collectionFor(model).create(data);
					if (!select || select.length === 0) return created as T;
					return Object.fromEntries(
						toFieldNames(model, select).filter((key) => key in created).map((key) => [key, created[key]]),
					) as T;
				},

				async findOne<T>({ model, where, select, join }: { model: string; where: Where[]; select?: string[] | undefined; join?: JoinConfig | undefined }) {
					let q = await query(model, where);
					if (select && select.length > 0) q = q.select(...toFieldNames(model, select));
					const row = await q.first();
					if (row && join && Object.keys(join).length > 0) await loadJoins([row], join);
					return row as T | null;
				},

				async findMany<T>({ model, where, limit, select, sortBy, offset, join }: {
					model: string;
					where?: Where[] | undefined;
					limit: number;
					select?: string[] | undefined;
					sortBy?: { field: string; direction: "asc" | "desc" } | undefined;
					offset?: number | undefined;
					join?: JoinConfig | undefined;
				}) {
					// MongoDB reads `limit(0)` as "no limit"; Better Auth means "no rows".
					if (limit === 0) return [] as T[];
					let q = await query(model, where);
					if (select && select.length > 0) q = q.select(...toFieldNames(model, select));
					if (sortBy?.field) {
						q = q.orderBy({ [getFieldName({ model, field: sortBy.field })]: sortBy.direction === "desc" ? -1 : 1 });
					}
					if (Number.isFinite(limit) && limit > 0) q = q.limit(limit);
					if (typeof offset === "number" && offset > 0) q = q.offset(offset);
					const rows = await q.all();
					if (join && Object.keys(join).length > 0) await loadJoins(rows, join);
					return rows as T[];
				},

				async count({ model, where }) {
					// shortcut: reads every matching id because the Mongo ORM has no
					// count/aggregate; switch to a `db.query` `$count` pipeline if
					// counts over large collections show up in profiles.
					return (await (await query(model, where)).select("id").all()).length;
				},

				async update<T>({ model, where, update }: { model: string; where: Where[]; update: T }) {
					// `findOneAndUpdate`: one document, atomically, returned after the write.
					return (await (await queryForWrite(model, where)).updateFirst(update as Record<string, unknown>)) as T | null;
				},

				async updateMany({ model, where, update }) {
					return (await queryForWrite(model, where)).updateAndCount(update);
				},

				async delete({ model, where }) {
					await (await queryForWrite(model, where)).deleteFirst();
				},

				async deleteMany({ model, where }) {
					return (await queryForWrite(model, where)).deleteAndCount();
				},

				async consumeOne<T>({ model, where }: { model: string; where: Where[] }) {
					// `findOneAndDelete`: exactly one matching document is removed and
					// returned, atomically — two concurrent consumers cannot both win.
					return (await (await queryForWrite(model, where)).deleteFirst()) as T | null;
				},

				async incrementOne<T>({ model, where, increment, set }: {
					model: string;
					where: Where[];
					increment: Record<string, number>;
					set?: Record<string, unknown> | undefined;
				}) {
					// One `findOneAndUpdate` with `$inc` + `$set`: the read and the write
					// are a single server-side operation, so no transaction is needed.
					const q = await queryForWrite(model, where);
					const row = await q.updateFirst((fields) => [
						...Object.entries(increment).map(([field, delta]) => fields[field]!.inc(delta)),
						...Object.entries(set ?? {})
							.filter(([, value]) => value !== undefined)
							.map(([field, value]) => fields[field]!.set(value)),
					]);
					return row as T | null;
				},

				async createSchema({ file, tables }) {
					const { createPrisma8Schema } = await import("./schema-generator");
					const { discoverContract } = await import("./contract-discovery");
					const discovered = await discoverContract({ ...(file !== undefined ? { file } : {}) });
					const generateId = authOptions.advanced?.database?.generateId;
					return createPrisma8Schema({
						tables,
						provider: "mongodb",
						usePlural: config.usePlural ?? false,
						// Better Auth's default ids are ObjectId hex strings (see
						// `customIdGenerator` below) and are stored as ObjectIds,
						// like its own mongodbAdapter. A UUID or a custom generator
						// produces strings the ObjectId codec refuses.
						useStringId: generateId === "uuid" || typeof generateId === "function",
						file: discovered.path,
						mode: discovered.mode,
						...(discovered.existingSource !== undefined ? { existingSchema: discovered.existingSource } : {}),
					});
				},

				options: config,
			};
		};

	const factoryConfig: DBAdapterFactoryConfig<BetterAuthOptions> = {
		adapterId: "prisma8",
		adapterName: "Prisma 8 Adapter",
		usePlural: config.usePlural ?? false,
		debugLogs: config.debugLogs ?? false,
		supportsJSON: true,
		supportsArrays: true,
		supportsDates: true,
		supportsBooleans: true,
		// Same as Better Auth's mongodbAdapter: MongoDB has no sequences.
		supportsNumericIds: false,
		supportsUUIDs: false,
		customIdGenerator: objectIdHex,
		// Prisma 8's Mongo client has no `db.transaction(...)`; `prisma8Adapter`
		// refuses `transaction: true` before it gets here.
		transaction: false,
	};

	const adapter = createAdapterFactory({ config: factoryConfig, adapter: createCustomAdapter() });
	return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
		const instance = adapter(options);
		registerContractCheck(instance, { ...config, contract, options });
		return instance;
	};
};
