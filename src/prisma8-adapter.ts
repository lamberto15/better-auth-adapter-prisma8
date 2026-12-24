import type { BetterAuthOptions } from "@better-auth/core";
import type {
	AdapterFactoryCustomizeAdapterCreator,
	AdapterFactoryOptions,
	CleanedWhere,
	DBAdapter,
	DBAdapterDebugLogOption,
	DBAdapterFactoryConfig,
	JoinConfig,
	Where,
} from "@better-auth/core/db/adapter";
import { createAdapterFactory } from "@better-auth/core/db/adapter";
import { BetterAuthError } from "@better-auth/core/error";
import { registerContractCheck } from "./contract-check";
import { prisma8MongoAdapter } from "./mongo-adapter";
import type { GenerateContractOptions } from "./schema-generator";
// The standalone predicate combinators. Prisma's ORM client reference puts
// these on `@prisma/orm-postgres/orm-client` (the field-level operators like
// `u.email.eq(...)` come off the field accessor instead). v0.1.0 imported them
// from `@internal/sql-orm-client`, which does not exist.
import { all, and, or, not } from "@prisma/orm-postgres/orm-client";
// Prisma 8's Postgres Temporal timestamp codecs (`TimestamptzTemporal`, and
// `DateTime` in contracts emitted before 8.0.0-rc.22) require a TC39
// `Temporal.Instant` and *reject* a native `Date`. Better Auth, meanwhile,
// always hands adapters — and expects back — native `Date` objects for
// every date-typed field, which is exactly what this adapter's
// `supportsDates: true` promises it. No current Node.js version ships
// `Temporal` natively, so this package depends on the TC39 reference
// polyfill and converts those fields at the boundary: dates go out as
// `Temporal.Instant`, rows come back with real `Date` objects, and neither
// Better Auth nor the caller of this adapter ever sees Temporal.
import { Temporal as TemporalPolyfill } from "@js-temporal/polyfill";
// Reuse whatever Temporal is already global (a consuming app's own polyfill,
// or eventually a native implementation) rather than always installing this
// package's own instance: some Temporal consumers narrow by identity against
// `globalThis.Temporal`, not by duck typing, so two different polyfill
// instances are not interchangeable.
const Temporal: typeof TemporalPolyfill =
	(globalThis as { Temporal?: typeof TemporalPolyfill }).Temporal ?? TemporalPolyfill;
(globalThis as { Temporal?: typeof TemporalPolyfill }).Temporal ??= Temporal;

/**
 * The structural surface this adapter needs from a Prisma Next `db` client,
 * as constructed by `postgres<Contract>(...)` from
 * `@prisma/orm-postgres/runtime`.
 *
 * Kept structural (rather than importing the concrete client type) because
 * this adapter has no access to any particular app's generated `Contract` —
 * `db.orm.<schema>` is keyed by whatever PascalCase model names that app's
 * contract declares.
 */
export interface PrismaNextFieldProxyEntry {
	eq(value: unknown): unknown;
	neq(value: unknown): unknown;
	lt(value: unknown): unknown;
	lte(value: unknown): unknown;
	gt(value: unknown): unknown;
	gte(value: unknown): unknown;
	like(value: unknown): unknown;
	ilike(value: unknown): unknown;
	in(values: readonly unknown[]): unknown;
	isNull(): unknown;
	isNotNull(): unknown;
	/**
	 * Sort directives. The ORM reference documents `orderBy()` as taking a
	 * callback returning `f.field.asc()` / `f.field.desc()`, so these live on
	 * the same field proxy as the comparison operators — declaring them here
	 * removes the `as any` cast `findMany` used to need.
	 */
	asc(): unknown;
	desc(): unknown;
	/**
	 * `notIn` is documented alongside `in` on the Postgres field proxy, but is
	 * declared optional so a runtime (or a test double) that only exposes `in`
	 * still type-checks; `buildSingleCondition` falls back to `not(in(...))`.
	 */
	notIn?(values: readonly unknown[]): unknown;
}

export type PrismaNextFieldProxy = Record<string, PrismaNextFieldProxyEntry>;
/** `fns.raw` from the ORM's where-callback tools: a SQL fragment, typed by `.returns(...)`. */
export type PrismaNextRawSql = (
	strings: TemplateStringsArray,
	...values: unknown[]
) => { returns(spec: { codecId: string }): unknown };
export interface PrismaNextCallbackTools {
	fns?: { raw?: PrismaNextRawSql } | undefined;
}
export type PrismaNextPredicate = (
	fields: PrismaNextFieldProxy,
	tools?: PrismaNextCallbackTools,
) => unknown;

export interface PrismaNextAggregateApi {
	count(): unknown;
}

export interface PrismaNextOrmCollection {
	where(
		predicate: PrismaNextPredicate | Record<string, unknown>,
	): PrismaNextOrmCollection;
	select(...fields: readonly string[]): PrismaNextOrmCollection;
	orderBy(
		sorters:
			| ((fields: PrismaNextFieldProxy) => unknown)
			| ReadonlyArray<(fields: PrismaNextFieldProxy) => unknown>,
	): PrismaNextOrmCollection;
	limit(count: number): PrismaNextOrmCollection;
	offset(count: number): PrismaNextOrmCollection;
	/**
	 * The ORM lane's documented pagination pair is `.take(n)` / `.skip(n)`
	 * (`.limit()` / `.offset()` are the SQL-builder lane's spelling). Both are
	 * declared: `take`/`skip` are preferred at runtime when present, with
	 * `limit`/`offset` as the fallback, so this adapter works against either
	 * spelling without a hard dependency on which one a given runtime ships.
	 */
	take?(count: number): PrismaNextOrmCollection;
	skip?(count: number): PrismaNextOrmCollection;
	/**
	 * Eager-loads a relation the contract declares, in the same statement on
	 * Postgres. Optional: without it, joins fall back to one batched query
	 * per joined model (see `loadJoins`).
	 */
	include?(
		relation: string,
		refine?: (branch: PrismaNextOrmCollection) => PrismaNextOrmCollection,
	): PrismaNextOrmCollection;
	/**
	 * Resolves to every matching row. The runtime returns an
	 * `AsyncIterableResult`, which is awaitable to an array — that is the only
	 * mode this adapter uses. Note a result may be consumed once per mode:
	 * awaiting one and then `for await`-ing it throws `RUNTIME.ITERATOR_CONSUMED`.
	 */
	all(): Promise<Record<string, unknown>[]>;
	first(
		filter?: Record<string, unknown> | PrismaNextPredicate,
	): Promise<Record<string, unknown> | null>;
	create(data: Record<string, unknown>): Promise<Record<string, unknown>>;

	// Every mutation comes in three forms: the singular one affects exactly one
	// row and returns it, the `*All` form affects every match and returns the
	// rows, and the `*Count` form affects every match and returns only how many.
	// Getting this triple wrong is how an adapter turns a single-row write into
	// a silent mass mutation, so each is bound to the operation that actually
	// means it rather than being emulated on top of one of the others.

	/** Updates exactly one matching row — never fans out — and returns it. */
	updateFirst(data: Record<string, unknown>): Promise<Record<string, unknown> | null>;
	/** Updates every matching row, returning the updated rows. */
	updateAll(data: Record<string, unknown>): Promise<Record<string, unknown>[]>;
	/**
	 * Updates every matching row, returning only the affected count.
	 *
	 * Spelled `updateAndCount`, not `updateCount` — the installed
	 * `@prisma/orm-family-sql` package's `orm-client.d.mts` declares
	 * `updateAndCount`/`deleteAndCount`/`createAndCount`; Prisma's own
	 * "Writing data" docs say `updateCount`/`deleteCount`/`createCount`,
	 * which is wrong for this package version.
	 */
	updateAndCount(data: Record<string, unknown>): Promise<number>;
	/** Deletes exactly one matching row and returns it. */
	deleteFirst(): Promise<Record<string, unknown> | null>;
	/** Deletes every matching row, returning the deleted rows. */
	deleteAll(): Promise<Record<string, unknown>[]>;
	/** Deletes every matching row, returning only the affected count — see `updateAndCount`'s note on the real vs. documented method name. */
	deleteAndCount(): Promise<number>;

	aggregate<T extends Record<string, unknown>>(
		project: (aggregate: PrismaNextAggregateApi) => T,
	): Promise<T>;
}

/**
 * On PostgreSQL the ORM facet is keyed by database schema namespace before it
 * is keyed by model: `db.orm.public.User`, where `public` is the default
 * schema. (MongoDB instead exposes collections directly as `db.orm.users`,
 * which is one of the reasons Mongo is out of scope here.)
 */
export type PrismaNextOrmNamespace = Record<string, PrismaNextOrmCollection>;

export interface PrismaNextTransactionContext {
	orm: unknown;
}

/**
 * The `db` client this adapter is constructed with.
 *
 * `orm` is deliberately typed as `unknown` rather than as a structural mirror
 * of the real client. A generated `PostgresClient<Contract>` carries per-model
 * collection types far richer than the slice used here, and any hand-written
 * interface that tried to match them gets rejected on the first method it does
 * not name — which is exactly the
 * `Type 'OrmNamespace<…>' is missing the following properties` error that
 * v0.1.0 produced against a real client. Narrowing to the shape above happens
 * once, inside `getOrmCollection`, where a missing namespace or model is
 * reported as an actionable error instead of a structural type mismatch.
 */
export interface PrismaNextDb {
	orm: unknown;
	/**
	 * Present on every SQL façade — Prisma 8 has no `transaction` method for MongoDB yet.
	 * Optional because the adapter degrades gracefully when it is absent.
	 */
	transaction?: unknown;
}

/** A relation as `db.contract` declares it in the domain model (`domain.namespaces.<ns>.models.<Model>.relations`). */
interface ContractRelation {
	to?: { namespace?: string; model?: string };
	cardinality?: string;
	on?: { localFields?: readonly string[]; targetFields?: readonly string[] };
}

export interface Prisma8AdapterConfig {
	/**
	 * Which Prisma Next target façade `db` was built from.
	 *
	 * `mysql` and `mariadb` are separate façades (`@prisma/orm-mysql`,
	 * `@prisma/orm-mariadb`) over the same MySQL target and codecs, and the
	 * adapter treats them alike.
	 *
	 * `"mongodb"` (a client from `@prisma/orm-mongo/runtime`) runs on its own
	 * lane in `./mongo-adapter`: collections are addressed as
	 * `db.orm.<collection>`, there is no `db.transaction(...)` (so
	 * `transaction: true` is refused), and `consumeOne` / `incrementOne` use
	 * Mongo's atomic `findOneAndDelete` / `findOneAndUpdate` instead of a
	 * transactional read-then-write.
	 */
	provider: "postgresql" | "sqlite" | "mysql" | "mariadb" | "mongodb";

	/**
	 * The database schema namespace models are addressed under —
	 * `db.orm.<schema>.<Model>`. Prisma 8 keys the ORM facet by schema before
	 * model on PostgreSQL, and `public` is its default schema. Override this if
	 * your contract puts Better Auth's models in a different schema. Ignored on
	 * SQLite, MySQL and MariaDB, whose ORM facet is flat (`db.orm.<Model>`).
	 * @default "public"
	 */
	schema?: string | undefined;

	/**
	 * Have the Prisma ORM mint ids with this generator instead of Better Auth:
	 * the generated contract declares `@onCreate(ulid())` (etc.) on every id,
	 * and Better Auth stops generating them. Leave
	 * `advanced.database.generateId` unset: `"serial"` and `"uuid"` take
	 * precedence in the generated contract.
	 */
	idGenerator?: GenerateContractOptions["idGenerator"];

	/**
	 * Enable debug logs for the adapter.
	 * @default false
	 */
	debugLogs?: DBAdapterDebugLogOption | undefined;

	/**
	 * Use plural table names.
	 * @default false
	 */
	usePlural?: boolean | undefined;

	/**
	 * Whether to execute multi-operation writes (e.g. a Better Auth release
	 * migration, or a plugin's multi-step write) inside a `db.transaction(...)`.
	 *
	 * **The `false` default is not atomic.** That is Better Auth's own factory
	 * behaviour, not a gap in this adapter: with no transaction implementation
	 * configured, `adapter.transaction(cb)` just calls `cb(adapter)` directly —
	 * no wrapping, no rollback — so a failure partway through a multi-step
	 * write leaves the earlier steps committed. Set this `true` if anything
	 * using this adapter relies on a multi-step operation being all-or-nothing.
	 *
	 * Only governs the *factory-level* `adapter.transaction(cb)` entry point.
	 * `consumeOne` and `incrementOne` always try to open their own transaction
	 * regardless of this setting, because they are read-then-write pairs whose
	 * correctness — not merely their grouping — depends on it; called from
	 * inside an already-open transaction, they reuse it rather than opening a
	 * second one.
	 *
	 * `update`, `delete` and `deleteMany` do *not* open one, and do not need
	 * to: each is a single statement that the runtime executes atomically on
	 * its own (`update`/`delete` narrow to one row by identity inside that
	 * statement).
	 * @default false
	 */
	transaction?: boolean | undefined;
}

/**
 * Prisma Next contract model names are PascalCase (`db.orm.public.User`), but
 * Better Auth passes lowercase (optionally pluralized) model names into
 * every adapter call. Capitalize the first letter to bridge the two; this
 * assumes the contract's model names match Better Auth's schema names up to
 * casing, which is true for `@better-auth/cli` generated contracts and for
 * hand-authored contracts that follow the same convention.
 */
function toContractModelName(model: string): string {
	return model.length === 0 ? model : model[0]!.toUpperCase() + model.slice(1);
}

/**
 * Resolve `db.orm.<schema>.<Model>` for a Better Auth model name.
 *
 * The two lookups fail for different reasons and so are reported separately: a
 * missing namespace almost always means the `schema` config is wrong (or the
 * client is a Mongo one, which has no namespace layer at all), whereas a
 * missing model means the contract simply doesn't declare it yet.
 */
function getOrmCollection(
	db: Pick<PrismaNextDb, "orm"> | PrismaNextTransactionContext,
	model: string,
	schema: string | undefined,
): PrismaNextOrmCollection {
	const namespaces = db.orm as Record<string, PrismaNextOrmNamespace | undefined>;
	if (namespaces == null || typeof namespaces !== "object") {
		throw new BetterAuthError(
			"The client passed to prisma8Adapter has no usable 'orm' facet. Pass the client returned by postgres<Contract>(...) from '@prisma/orm-postgres/runtime'.",
		);
	}

	// `undefined` schema: a flat ORM facet (SQLite, MySQL, MariaDB), models directly on `db.orm`.
	const namespace = schema === undefined ? (db.orm as PrismaNextOrmNamespace) : namespaces[schema];
	if (!namespace) {
		const available = Object.keys(namespaces).join(", ") || "none";
		throw new BetterAuthError(
			`Schema namespace '${schema}' does not exist on db.orm (available: ${available}). Prisma 8 addresses models as db.orm.<schema>.<Model> on PostgreSQL — set the adapter's 'schema' option to the namespace your contract uses.`,
		);
	}

	const contractModel = toContractModelName(model);
	const collection = namespace[contractModel];
	if (!collection) {
		throw new BetterAuthError(
			`Model ${model} (contract model ${schema === undefined ? "" : `${schema}.`}${contractModel}) does not exist in the data contract. Add it to contract.prisma and run 'prisma contract emit'.`,
		);
	}
	return collection;
}

/** Duck-checks a `Temporal.Instant` by its `epochMilliseconds` getter — real
 * per the TC39 spec on both the polyfill and any future native
 * implementation — rather than `instanceof`, which would reject a value
 * built by a *different* Temporal module instance than this file's. */
function isTemporalInstant(value: unknown): value is { epochMilliseconds: number } {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { epochMilliseconds?: unknown }).epochMilliseconds === "number"
	);
}

/** How a column's codec takes a value when that differs from what Better Auth passes. */
type StorageKind = "instant" | "bigint" | undefined;

/** `Date` → `Temporal.Instant` and `number` → `bigint` for the codecs that require them; anything else passes through untouched. */
function toStorageValue(value: unknown, kind: StorageKind): unknown {
	if (kind === "instant" && value instanceof Date) {
		return Temporal.Instant.fromEpochMilliseconds(value.getTime());
	}
	if (kind === "bigint" && typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
	return value;
}

/** The way back: Better Auth expects a `Date` and a `number`. A `bigint` a number cannot hold exactly stays one. */
function fromStorageValue(value: unknown): unknown {
	if (typeof value === "bigint") {
		const number = Number(value);
		return Number.isSafeInteger(number) ? number : value;
	}
	return isTemporalInstant(value) ? new Date(value.epochMilliseconds) : value;
}

/** Shallow-converts every own value of a create/update payload for storage. Better Auth's models are flat, so a shallow walk is sufficient. */
function toStorageRow(
	data: Record<string, unknown>,
	kindOf: (field: string) => StorageKind,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(data)) out[key] = toStorageValue(value, kindOf(key));
	return out;
}

/** Shallow-converts every own value of a row read back from storage. */
function fromStorageRow<T>(row: T): T {
	if (row === null || typeof row !== "object") return row;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
		out[key] = fromStorageValue(value);
	}
	return out as T;
}

/**
 * Wraps a raw ORM collection so every date value crossing the boundary is
 * converted transparently — `Date` out to storage, `Temporal.Instant` back
 * in as `Date` — without the rest of the adapter needing to know Temporal
 * exists. `.where(...)`'s *predicate function* still needs its own
 * conversion at the point a date is compared (see `buildSingleCondition`),
 * since predicate values never pass through this wrapper's methods; every
 * other narrowing/read/write method is re-wrapped so the whole chain
 * (`.where(...).select(...).all()`, etc.) stays converted end to end.
 */
function withValueConversion(
	collection: PrismaNextOrmCollection,
	kindOf: (field: string) => StorageKind,
): PrismaNextOrmCollection {
	const toStorage = (data: Record<string, unknown>) => toStorageRow(data, kindOf);
	const wrap = (query: PrismaNextOrmCollection): PrismaNextOrmCollection => ({
		where: (predicate) => wrap(query.where(predicate)),
		select: (...fields) => wrap(query.select(...fields)),
		orderBy: (sorters) => wrap(query.orderBy(sorters)),
		limit: (count) => wrap(query.limit(count)),
		offset: (count) => wrap(query.offset(count)),
		...(query.take ? { take: (count: number) => wrap(query.take!(count)) } : {}),
		...(query.skip ? { skip: (count: number) => wrap(query.skip!(count)) } : {}),
		...(query.include
			? {
					include: (
						relation: string,
						refine?: (branch: PrismaNextOrmCollection) => PrismaNextOrmCollection,
					) => wrap(query.include!(relation, refine)),
				}
			: {}),
		all: async () => (await query.all()).map((row) => fromStorageRow(row)),
		first: async (filter) => {
			const row = await (filter === undefined ? query.first() : query.first(filter));
			return row ? fromStorageRow(row) : null;
		},
		create: async (data) => fromStorageRow(await query.create(toStorage(data))),
		updateFirst: async (data) => {
			const row = await query.updateFirst(toStorage(data));
			return row ? fromStorageRow(row) : null;
		},
		updateAll: async (data) =>
			(await query.updateAll(toStorage(data))).map((row) => fromStorageRow(row)),
		updateAndCount: (data) => query.updateAndCount(toStorage(data)),
		deleteFirst: async () => {
			const row = await query.deleteFirst();
			return row ? fromStorageRow(row) : null;
		},
		deleteAll: async () => (await query.deleteAll()).map((row) => fromStorageRow(row)),
		deleteAndCount: () => query.deleteAndCount(),
		aggregate: (project) => query.aggregate(project),
	});
	return wrap(collection);
}

/**
 * Escape the characters SQL `LIKE` treats specially so a user-supplied value
 * is matched literally rather than as a pattern. Prisma does *not* do this
 * for you — its `contains` / `startsWith` / `equals + mode: insensitive`
 * filters pass the value straight into `LIKE`, which is a documented
 * long-standing footgun (an `equals` of `"admin%"` matching every admin*
 * row). Better Auth compares credentials and identifiers through these
 * operators, so over-matching here is an auth-bypass class of bug: always
 * escape.
 *
 * The escape character is `\`: the default on PostgreSQL, MySQL and
 * MariaDB. SQLite has no default, so its `LIKE`s carry an explicit
 * `ESCAPE '\'` (see `insensitiveLike`; case-sensitive matches use `GLOB`).
 */
function escapeLikeLiteral(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function likePatternFor(
	value: string,
	operator: "contains" | "starts_with" | "ends_with",
): string {
	const escaped = escapeLikeLiteral(value);
	switch (operator) {
		case "contains":
			return `%${escaped}%`;
		case "starts_with":
			return `${escaped}%`;
		case "ends_with":
			return `%${escaped}`;
	}
}

/** The same match as a case-sensitive SQLite `GLOB` (its `LIKE` ignores ASCII case). */
function globPatternFor(
	value: string,
	operator: "contains" | "starts_with" | "ends_with",
): string {
	const escaped = value.replace(/[*?[]/g, (char) => `[${char}]`);
	return operator === "contains"
		? `*${escaped}*`
		: operator === "starts_with"
			? `${escaped}*`
			: `*${escaped}`;
}

/** The boolean codec each target's `fns.raw` condition is typed with. */
const BOOLEAN_CODEC: Record<Exclude<Prisma8AdapterConfig["provider"], "mongodb">, string> = {
	postgresql: "pg/bool@1",
	sqlite: "sqlite/boolean@1",
	mysql: "mysql/boolean@1",
	mariadb: "mysql/boolean@1",
};

/**
 * Wrap a raw runtime/driver failure in a `BetterAuthError` that names the
 * model and the operation, keeping the original error as `cause` so nothing
 * is swallowed. `BetterAuthError`s raised by this adapter (or by the core
 * factory) already carry actionable text and pass through untouched.
 */
async function withOperationContext<T>(
	model: string,
	operation: string,
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof BetterAuthError) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new BetterAuthError(
			`[prisma8] ${operation} on model "${model}" failed: ${detail}`,
			{ cause: error },
		);
	}
}

/** How often `incrementOne` retries after losing a race before giving up. */
const MAX_INCREMENT_ATTEMPTS = 20;

export const prisma8Adapter = (db: PrismaNextDb, config: Prisma8AdapterConfig) => {
	// `db.orm` / `db.transaction` are declared `unknown` so that a real
	// generated client is assignable (see `PrismaNextDb`), so the narrowing to
	// the slice this adapter uses happens here, once.
	const runTransaction = db.transaction as
		| (<T>(callback: (tx: PrismaNextTransactionContext) => Promise<T>) => Promise<T>)
		| undefined;
	const dbSupportsTransactions = typeof runTransaction === "function";
	// Only Postgres keys `db.orm` by schema; the other SQL façades are flat.
	const schemaNamespace =
		config.provider === "postgresql" ? (config.schema ?? "public") : undefined;

	// Each field's codec, from the contract the client was built with.
	// `DateTime` takes a JS `Date`; only a Temporal instant codec
	// (`TimestamptzTemporal`, `DateTime(as: temporal)`) takes a
	// `Temporal.Instant`, and only a bare `BigInt` takes a `bigint`. Flat
	// targets (SQLite, MySQL, MariaDB) keep their models in the unbound namespace.
	const contractNamespace = schemaNamespace ?? "unbound";
	const contractModels = (
		db as {
			contract?: {
				domain?: {
					namespaces?: Record<
						string,
						{
							models?: Record<
								string,
								{
									fields?: Record<string, { type?: { codecId?: string } }>;
									relations?: Record<string, ContractRelation>;
								}
							>;
						}
					>;
				};
			};
		}
	).contract?.domain?.namespaces?.[contractNamespace]?.models;
	const storageKindOf = (model: string, field: string): StorageKind => {
		const codecId = contractModels?.[toContractModelName(model)]?.fields?.[field]?.type?.codecId;
		if (codecId === undefined) return undefined;
		if (/^(pg\/timestamp(tz)?|sqlite\/datetime|mysql\/(datetime|timestamp))-temporal@/.test(codecId)) {
			return "instant";
		}
		return /^(pg\/int8|(sqlite|mysql)\/bigint)@/.test(codecId) ? "bigint" : undefined;
	};

	/**
	 * The name of the relation `model` declares in the contract that is exactly
	 * Better Auth's join to `joinModel`: same single-column pair, same
	 * namespace, and a cardinality whose result shape matches (an object for
	 * `one-to-one`, an array otherwise). Relations are matched by shape, not
	 * by name, because generated and hand-written contracts name them freely.
	 */
	const relationFor = (
		model: string,
		joinModel: string,
		on: { from: string; to: string },
		oneToOne: boolean,
	): string | undefined => {
		const relations = contractModels?.[toContractModelName(model)]?.relations ?? {};
		const cardinalities = oneToOne ? ["1:1", "N:1"] : ["1:N"];
		return Object.entries(relations).find(
			([, relation]) =>
				relation.to?.model === toContractModelName(joinModel) &&
				(relation.to.namespace ?? contractNamespace) === contractNamespace &&
				cardinalities.includes(relation.cardinality ?? "") &&
				relation.on?.localFields?.length === 1 &&
				relation.on.localFields[0] === on.from &&
				relation.on.targetFields?.length === 1 &&
				relation.on.targetFields[0] === on.to,
		)?.[0];
	};

	/**
	 * `getOrmCollection` plus the date-conversion wrapper, in one call —
	 * every collection the adapter touches goes through here so neither
	 * concern can be forgotten at a call site.
	 */
	const resolveCollection = (
		client: Pick<PrismaNextDb, "orm"> | PrismaNextTransactionContext,
		model: string,
	): PrismaNextOrmCollection => {
		const collection = getOrmCollection(client, model, schemaNamespace);
		return withValueConversion(collection, (field) => storageKindOf(model, field));
	};

	if (config.transaction === true && !dbSupportsTransactions) {
		throw new BetterAuthError(
			"[prisma8] `transaction: true` was requested but the provided Prisma Next client has no `db.transaction(...)`. Prisma 8 provides one on its SQL façades but not on MongoDB — use a SQL client, or set `transaction: false`.",
		);
	}

	if (config.provider === "mongodb") return prisma8MongoAdapter(db, config);
	const sqlProvider = config.provider;

	// Bound by the returned `(options) => adapter` call. Held in a mutable
	// closure because `createAdapterFactory` needs the config (including the
	// `transaction` implementation, which itself needs the options to build a
	// nested adapter) before Better Auth ever hands us its options.
	let lazyOptions: BetterAuthOptions | null = null;

	const createCustomAdapter =
		(
			client: Pick<PrismaNextDb, "orm"> | PrismaNextTransactionContext,
			inTransaction = false,
		): AdapterFactoryCustomizeAdapterCreator =>
		({ getFieldName, options: authOptions }) => {
			/**
			 * Run `body` with transactional isolation where that is possible.
			 *
			 * - Already inside a `db.transaction(...)`: reuse it rather than
			 *   open a savepoint (`tx.transaction(...)`, which Prisma has had
			 *   since 8.0.0-rc.25). Better Auth flattens nested transactions
			 *   itself — `runWithTransaction` just calls the inner callback
			 *   when one is already active, so an inner failure fails the
			 *   whole unit — and the enclosing transaction already provides
			 *   the isolation these helpers need.
			 * - Otherwise open one, *regardless of `config.transaction`*: that
			 *   flag is about grouping multiple adapter calls, whereas the
			 *   read-then-guarded-write helpers below are only correct when
			 *   their read and write are in the same transaction.
			 * - If the client has no `transaction` method at all (a partial
			 *   façade or a test double), degrade to running the body
			 *   unwrapped rather than throwing: the guarded predicates still
			 *   make the write conditional on the row not having changed, so
			 *   the worst case is a lost update reported as `null`, not a
			 *   clobbered row.
			 */
			const runInTransaction = async <T>(
				body: (tx: PrismaNextTransactionContext) => Promise<T>,
			): Promise<T> => {
				if (inTransaction || !runTransaction) {
					return body({ orm: client.orm });
				}
				return runTransaction(body);
			};

			const requireField = (
				fields: PrismaNextFieldProxy,
				fieldName: string,
				sourceField = fieldName,
			): PrismaNextFieldProxyEntry => {
				const field = fields[fieldName];
				if (!field) {
					throw new BetterAuthError(
						`Field ${sourceField} (mapped to ${fieldName}) is not present on the ORM field proxy for this query.`,
					);
				}
				return field;
			};

			/** A predicate that is false for every row, on a column of any type. */
			const neverMatches = (field: PrismaNextFieldProxyEntry): unknown =>
				and(field.isNull(), field.isNotNull());

			/** A predicate that is true for every row, on a column of any type. */
			const alwaysMatches = (field: PrismaNextFieldProxyEntry): unknown =>
				or(field.isNull(), field.isNotNull());

			const asArray = (
				value: unknown,
				operator: string,
				field: string,
				model: string,
			): unknown[] => {
				if (!Array.isArray(value)) {
					throw new BetterAuthError(
						`[prisma8] The '${operator}' operator on ${model}.${field} requires an array value, received ${typeof value}.`,
					);
				}
				return value;
			};

			const buildSingleCondition = (
				fields: PrismaNextFieldProxy,
				model: string,
				where: Where,
				tools?: PrismaNextCallbackTools,
			): unknown => {
				// `CleanedWhere.field` has already been mapped through
				// `getFieldName` by the factory; re-running it is idempotent
				// (the reverse lookup in `getDefaultFieldName` resolves a
				// mapped name back to its schema key) and keeps this correct
				// for callers that drive the `CustomAdapter` directly with raw
				// schema field names.
				const fieldName = getFieldName({ model, field: where.field });
				const field = requireField(fields, fieldName, where.field);

				// A `Date` value here (e.g. Better Auth comparing `expiresAt` for
				// session-cleanup queries) needs the same storage-side conversion
				// as create/update payloads — see `withValueConversion`'s doc.
				// `where.value` is never touched by that wrapper, since it never
				// passes through the collection's methods; array values (`in` /
				// `not_in`) are mapped element-wise. Non-Date values, including
				// every element of a non-Date array, pass through unchanged.
				const storageKind = storageKindOf(model, fieldName);
				const value = Array.isArray(where.value)
					? where.value.map((v) => toStorageValue(v, storageKind))
					: toStorageValue(where.value, storageKind);

				const operator = where.operator ?? "eq";
				const mode = where.mode ?? "sensitive";
				const isStringValue =
					typeof value === "string" ||
					(Array.isArray(value) && value.every((v) => typeof v === "string"));
				const insensitive = mode === "insensitive" && isStringValue;

				/**
				 * A SQL condition the field proxy cannot express, through the
				 * where callback's `fns.raw`. Only SQLite, MySQL and MariaDB
				 * need one: they have no `ilike`, SQLite's `LIKE` has no default
				 * escape character and ignores ASCII case, and MySQL's default
				 * collations compare case- and accent-insensitively.
				 */
				const sql = (strings: TemplateStringsArray, ...values: unknown[]): unknown => {
					const raw = tools?.fns?.raw;
					if (!raw) {
						throw new BetterAuthError(
							`[prisma8] String matching on ${config.provider} needs the ORM's 'fns.raw' in where callbacks, which this client does not pass.`,
						);
					}
					return raw(strings, ...values).returns({ codecId: BOOLEAN_CODEC[sqlProvider] });
				};
				const isMysqlFamily = config.provider === "mysql" || config.provider === "mariadb";

				/**
				 * Case-insensitive `LIKE` of an already-escaped pattern. Also how
				 * a *literal* is compared insensitively: LIKE-escaped first so
				 * wildcards inside it stay literal. SQLite's `LIKE` ignores ASCII
				 * case on its own; MySQL's ignores it only under a `_ci`
				 * collation, so both sides are lowered.
				 */
				const insensitiveLike = (pattern: string): unknown =>
					config.provider === "postgresql"
						? field.ilike(pattern)
						: config.provider === "sqlite"
							? sql`${field} LIKE ${pattern} ESCAPE '\\'`
							: sql`LOWER(${field}) LIKE LOWER(${pattern})`;

				/** Case-sensitive contains / starts_with / ends_with, whatever the collation. */
				const sensitiveLike = (
					literal: string,
					operator: "contains" | "starts_with" | "ends_with",
				): unknown =>
					config.provider === "postgresql"
						? field.like(likePatternFor(literal, operator))
						: config.provider === "sqlite"
							? sql`${field} GLOB ${globPatternFor(literal, operator)}`
							: sql`CAST(${field} AS BINARY) LIKE CAST(${likePatternFor(literal, operator)} AS BINARY)`;

				/**
				 * Case-sensitive equality. On MySQL/MariaDB a string is also
				 * compared byte for byte, since the default collations match
				 * `a` to `A` (and `e` to `é`); the plain `=` stays so the index
				 * is still used.
				 */
				const exactEq = (v: unknown): unknown =>
					isMysqlFamily && typeof v === "string"
						? and(field.eq(v), sql`CAST(${field} AS BINARY) = CAST(${v} AS BINARY)`)
						: field.eq(v);
				const exactMembers = (values: readonly unknown[]): boolean =>
					isMysqlFamily && values.every((v) => typeof v === "string");

				/**
				 * `in` / `not_in` have no case-insensitive primitive on the
				 * field proxy — there is no `ilikeIn` — so an insensitive
				 * membership test has to be expanded into one
				 * `ILIKE`-per-member. Only applied when every *non-null*
				 * member is a string: `isStringValue` above is `false` for a
				 * mixed array like `["a", null]`, but the nulls are split off
				 * before this is consulted, so the remaining members can still
				 * be compared insensitively.
				 */
				const insensitiveMembers = (values: readonly unknown[]): boolean =>
					mode === "insensitive" &&
					values.length > 0 &&
					values.every((v) => typeof v === "string");

				/** `or(...)` / `and(...)` that stay a bare condition when given exactly one. */
				const anyOf = (conditions: readonly unknown[]): unknown =>
					conditions.length === 1 ? conditions[0] : or(...conditions);
				const allOf = (conditions: readonly unknown[]): unknown =>
					conditions.length === 1 ? conditions[0] : and(...conditions);

				switch (operator) {
					case "eq": {
						// `= NULL` is never true in SQL; an `eq` against null
						// means "is null" everywhere in Better Auth.
						if (value === null) return field.isNull();
						return insensitive
							? insensitiveLike(escapeLikeLiteral(value as string))
							: exactEq(value);
					}
					case "ne": {
						// `<> NULL` is likewise never true — use IS NOT NULL.
						if (value === null) return field.isNotNull();
						if (insensitive) return not(insensitiveLike(escapeLikeLiteral(value as string)));
						return exactMembers([value]) ? not(exactEq(value)) : field.neq(value);
					}
					case "lt":
						return field.lt(value);
					case "lte":
						return field.lte(value);
					case "gt":
						return field.gt(value);
					case "gte":
						return field.gte(value);
					case "in": {
						const raw = asArray(value, operator, where.field, model);
						const hasNull = raw.some((v) => v == null);
						const values = raw.filter((v) => v != null);
						// `x IN (a, NULL)` never matches a NULL `x` in SQL, but
						// Prisma Client's `in: [a, null]` does — mirror Prisma.
						if (values.length === 0) {
							return hasNull ? field.isNull() : neverMatches(field);
						}
						const membership = insensitiveMembers(values)
							? anyOf(
									values.map((v) => insensitiveLike(escapeLikeLiteral(v as string))),
								)
							: exactMembers(values)
								? anyOf(values.map(exactEq))
								: field.in(values);
						return hasNull ? or(membership, field.isNull()) : membership;
					}
					case "not_in": {
						const raw = asArray(value, operator, where.field, model);
						const hasNull = raw.some((v) => v == null);
						const values = raw.filter((v) => v != null);
						if (values.length === 0) {
							// Excluding nothing matches everything; excluding
							// only null reads as "is not null".
							return hasNull ? field.isNotNull() : alwaysMatches(field);
						}
						// The insensitive form is `NOT (x ILIKE a OR x ILIKE b)`,
						// i.e. `NOT ILIKE` per member. Getting this wrong
						// *over*-matches — a `not_in` that fails to exclude a
						// differently-cased member returns a row the caller
						// asked to have excluded — which is the auth-bypass
						// direction, so it is expanded rather than silently
						// falling through to the case-sensitive primitive.
						if (insensitiveMembers(values)) {
							return allOf(
								values.map((v) => not(insensitiveLike(escapeLikeLiteral(v as string)))),
							);
						}
						if (exactMembers(values)) return allOf(values.map((v) => not(exactEq(v))));
						// `notIn` is the documented primitive; `not(in(...))` is
						// the fallback for proxies that don't expose it. Both
						// inherit SQL's three-valued logic: a NULL column value
						// satisfies neither, which is also Prisma's behaviour —
						// as does the `NOT ILIKE` expansion above.
						return field.notIn ? field.notIn(values) : not(field.in(values));
					}
					case "contains":
					case "starts_with":
					case "ends_with": {
						if (typeof where.value !== "string") {
							throw new BetterAuthError(
								`[prisma8] The '${operator}' operator on ${model}.${where.field} requires a string value, received ${typeof where.value}.`,
							);
						}
						return insensitive
							? insensitiveLike(likePatternFor(where.value, operator))
							: sensitiveLike(where.value, operator);
					}
					default:
						throw new BetterAuthError(`Unsupported where operator: ${operator}`);
				}
			};

			/**
			 * Compose the clauses exactly the way Better Auth's reference
			 * adapters do: every `AND` clause (the default connector) is
			 * required, and the `OR` clauses form a single alternative group
			 * that is itself ANDed onto the required ones — i.e. the classic
			 * Prisma `{ AND: [...], OR: [...] }` where-object, which
			 * intersects the two groups rather than unioning them.
			 *
			 * Consequences worth stating, because getting this wrong is a
			 * silent auth-bypass:
			 * - clauses that are all `OR` (including a lone first clause
			 *   marked `OR`) union with each other and nothing else;
			 * - a single `OR` clause mixed with `AND` clauses is *not* an
			 *   escape hatch that widens the result — it is simply ANDed on;
			 * - the connector on the first clause is not special-cased.
			 */
			const buildPredicate = (
				model: string,
				where: Where[] | undefined,
			): PrismaNextPredicate | undefined => {
				if (!where || where.length === 0) return undefined;
				return (fields: PrismaNextFieldProxy, tools?: PrismaNextCallbackTools) => {
					const andConditions: unknown[] = [];
					const orConditions: unknown[] = [];
					for (const clause of where) {
						const condition = buildSingleCondition(fields, model, clause, tools);
						if ((clause.connector ?? "AND") === "OR") orConditions.push(condition);
						else andConditions.push(condition);
					}

					const orGroup =
						orConditions.length === 0
							? undefined
							: orConditions.length === 1
								? orConditions[0]
								: or(...orConditions);

					if (andConditions.length === 0) {
						// `where.length > 0`, so an empty AND group implies a
						// non-empty OR group.
						return orGroup;
					}
					const all = orGroup === undefined ? andConditions : [...andConditions, orGroup];
					return all.length === 1 ? all[0] : and(...all);
				};
			};

			const withWhere = (
				collection: PrismaNextOrmCollection,
				model: string,
				where: Where[] | undefined,
			): PrismaNextOrmCollection => {
				const predicate = buildPredicate(model, where);
				return predicate ? collection.where(predicate) : collection;
			};

			/** For writes: Prisma refuses one without a filter, so changing every row has to be said with `all()`. */
			const withFilter = (
				collection: PrismaNextOrmCollection,
				model: string,
				where: Where[] | undefined,
			): PrismaNextOrmCollection => collection.where(buildPredicate(model, where) ?? (() => all()));

			const idEqPredicate = (id: unknown): PrismaNextPredicate => (fields) =>
				requireField(fields, "id").eq(id);

			/**
			 * Map a `select` list from Better Auth's *schema field names* to
			 * the column names the ORM addresses.
			 *
			 * The factory pre-maps `where[].field` for us, but not `select` —
			 * it hands the schema keys straight through and then filters its
			 * own output by those same keys after `transformOutput` has mapped
			 * the row back. So a model using Better Auth's `fields` remapping
			 * (`user: { fields: { email: "email_address" } }`) reaches the ORM
			 * asking for a column that does not exist. `sortBy.field` has the
			 * same problem and is already mapped; this closes the gap for
			 * `select`.
			 */
			const toColumnNames = (model: string, select: readonly string[]): string[] =>
				select.map((field) => getFieldName({ model, field }));

			const applyTake = (
				query: PrismaNextOrmCollection,
				count: number,
			): PrismaNextOrmCollection =>
				typeof query.take === "function" ? query.take(count) : query.limit(count);

			const applySkip = (
				query: PrismaNextOrmCollection,
				count: number,
			): PrismaNextOrmCollection =>
				typeof query.skip === "function" ? query.skip(count) : query.offset(count);

			/**
			 * Read-then-guarded-write helper for every mutation that must
			 * touch at most one row (`update`, `delete`, `consumeOne`,
			 * `incrementOne`): find the single target row inside a
			 * transaction, then re-apply the original predicate plus an `id`
			 * guard on the write so a concurrent writer that already
			 * invalidated the predicate causes the write to match zero rows
			 * instead of clobbering a stale read.
			 *
			 * The `id` guard is also what keeps a non-unique predicate from
			 * mutating or deleting sibling rows — the `CustomAdapter` contract
			 * is explicit that `consumeOne` "MUST NOT delete any additional
			 * rows that also match a non-unique predicate", and `update` is
			 * documented as "update a single row".
			 *
			 * Prisma Next's ORM mutations take literal values, not
			 * database-side expressions (there is no `{ increment: n }`
			 * shorthand as in the classic Prisma Client), so this is the only
			 * portable way to do a guarded read-modify-write.
			 */
			const readThenGuardedWrite = async <T>(
				model: string,
				where: Where[] | undefined,
				mutate: (
					tx: PrismaNextTransactionContext,
					target: Record<string, unknown>,
					guardedPredicate: PrismaNextPredicate,
				) => Promise<T | null>,
			): Promise<T | null> =>
				runInTransaction(async (tx) => {
					const collection = resolveCollection(tx, model);
					const target = await withWhere(collection, model, where).first();
					if (!target) return null;
					const id = target["id"];
					if (id === undefined || id === null) {
						throw new BetterAuthError(
							`[prisma8] Cannot safely mutate a single row of ${model}: the row the predicate matched has no 'id'. Ensure the contract model exposes an 'id' column.`,
						);
					}
					const basePredicate = buildPredicate(model, where);
					const guardedPredicate: PrismaNextPredicate = basePredicate
						? (fields, tools) => and(basePredicate(fields, tools), idEqPredicate(id)(fields))
						: idEqPredicate(id);
					return mutate(tx, target, guardedPredicate);
				});

			/**
			 * Normalizes a join key (a scalar FK/PK value) to something
			 * `Map` can compare by identity. Plain equality already works for
			 * the string/number ids every Better Auth join in practice keys
			 * on; `Date` is the one type in this adapter's value space where
			 * two equal-but-distinct instances would otherwise land in
			 * different map buckets.
			 */
			const joinKeyOf = (value: unknown): unknown =>
				value instanceof Date ? value.getTime() : value;

			/**
			 * Resolve every model in `join` for one or more already-fetched
			 * base rows, attaching each under its `join` key exactly as
			 * `transformOutput` expects (`modelName in data` checks the same
			 * key `join` was passed in under).
			 *
			 * The fallback for joins `includeJoins` cannot express as a
			 * contract relation (e.g. a hand-written contract without
			 * relations). It only runs when `options.advanced.database.joins` is on —
			 * otherwise the factory never forwards `join` to this adapter at
			 * all, and instead resolves it itself with `handleFallbackJoin`,
			 * one query per base row per joined model. That per-row fallback
			 * is what this method exists to beat: for `findMany`, every
			 * joined model here costs exactly *one* extra query, however many
			 * base rows there are — collect every base row's `on.from` value,
			 * fetch every matching related row with a single `.in(...)`, and
			 * group the results back onto their base row in this process
			 * rather than in the database.
			 *
			 * `on.from` / `on.to` are already real column names — the core
			 * factory resolves them through `getFieldName` before handing
			 * `join` to this adapter (`transformJoinClause` in
			 * `factory.mjs`), the same as `where[].field`. So this needs no
			 * contract-level relation declaration and works for any join the
			 * factory can describe, including a renamed field or a backwards
			 * (child-holds-the-FK) join — see `should join a model with
			 * modified field name` / the `backwards join` tests.
			 *
			 * There is a real limit-pushdown gap for a to-many join with a
			 * `limit`: SQL has no portable "top N per group" the field-proxy
			 * predicate lane can express, so the batched query fetches every
			 * matching related row for every base row's key and the
			 * per-base-row `limit` is applied in this process instead of in
			 * the query. That trades some over-fetching for correctness —
			 * the row *count* saved by batching (O(1) extra queries instead
			 * of O(base rows)) is the win this exists for; row *volume* per
			 * query is not reduced below what the equivalent N unbatched
			 * queries would have fetched in total.
			 */
			const loadJoins = async (
				model: string,
				rows: readonly Record<string, unknown>[],
				join: JoinConfig,
			): Promise<void> => {
				if (rows.length === 0) return;
				for (const [joinKey, joinConfig] of Object.entries(join)) {
					const { from, to } = joinConfig.on;
					const isOneToOne = joinConfig.relation === "one-to-one";
					const limit = joinConfig.limit ?? 100;

					const distinctValues = new Map<unknown, unknown>();
					for (const row of rows) {
						const value = row[from];
						if (value !== null && value !== undefined) {
							distinctValues.set(joinKeyOf(value), toStorageValue(value, storageKindOf(joinKey, to)));
						}
					}

					const grouped = new Map<unknown, Record<string, unknown>[]>();
					if (distinctValues.size > 0) {
						const joinedCollection = resolveCollection(client, joinKey);
						const matches = await joinedCollection
							.where((fields) => {
								const field = requireField(fields, to);
								return field.in([...distinctValues.values()]);
							})
							.all();
						for (const related of matches) {
							const key = joinKeyOf(related[to]);
							const bucket = grouped.get(key);
							if (bucket) bucket.push(related);
							else grouped.set(key, [related]);
						}
					}

					for (const row of rows) {
						const value = row[from];
						if (value === null || value === undefined) {
							row[joinKey] = isOneToOne ? null : [];
							continue;
						}
						const matches = grouped.get(joinKeyOf(value)) ?? [];
						row[joinKey] = isOneToOne ? (matches[0] ?? null) : matches.slice(0, limit);
					}
				}
			};

			/**
			 * Adds every join the contract declares a matching relation for
			 * to `query` as an `.include(...)`, which Prisma runs in the same
			 * SQL statement as the base read on Postgres, with a to-many
			 * `limit` applied per base row in SQL. `attach` then moves each
			 * included relation onto its `join` key and resolves whatever is
			 * left through `loadJoins`.
			 */
			const includeJoins = (
				model: string,
				query: PrismaNextOrmCollection,
				join: JoinConfig | undefined,
			) => {
				const included: Array<{ joinKey: string; relation: string; oneToOne: boolean }> = [];
				const rest: JoinConfig = {};
				for (const [joinKey, joinConfig] of Object.entries(join ?? {})) {
					const oneToOne = joinConfig.relation === "one-to-one";
					const relation = query.include
						? relationFor(model, joinKey, joinConfig.on, oneToOne)
						: undefined;
					if (!relation) {
						rest[joinKey] = joinConfig;
						continue;
					}
					query = query.include!(
						relation,
						oneToOne ? undefined : (branch) => applyTake(branch, joinConfig.limit ?? 100),
					);
					included.push({ joinKey, relation, oneToOne });
				}
				const attach = async (rows: Record<string, unknown>[]): Promise<void> => {
					for (const row of rows) {
						for (const { joinKey, relation, oneToOne } of included) {
							const value = row[relation];
							delete row[relation];
							// Nested rows skip `withValueConversion`'s shallow walk.
							row[joinKey] = oneToOne
								? fromStorageRow(value ?? null)
								: ((value ?? []) as Record<string, unknown>[]).map((r) => fromStorageRow(r));
						}
					}
					await loadJoins(model, rows, rest);
				};
				return { query, attach };
			};

			return {
				async create<T extends Record<string, any>>({
					model,
					data,
					select,
				}: {
					model: string;
					data: T;
					select?: string[] | undefined;
				}) {
					return withOperationContext(model, "create", async () => {
						const collection = resolveCollection(client, model);
						const created = await collection.create(data);
						// The core factory never forwards `select` to
						// `CustomAdapter.create` (it filters the created row
						// itself, after `transformOutput`), but the contract
						// declares the parameter, so honour it for anyone
						// driving this adapter directly. Projecting the
						// returned row in JS rather than chaining `.select()`
						// keeps `create`'s single documented shape — the ORM
						// lane does not document `select` on a create.
						if (!select || select.length === 0) return created as T;
						// `created` is keyed by column name, so the projection
						// list has to be too — see `toColumnNames`.
						return Object.fromEntries(
							toColumnNames(model, select)
								.filter((key) => key in created)
								.map((key) => [key, created[key]]),
						) as T;
					});
				},

				async findOne<T>({
					model,
					where,
					select,
					join,
				}: {
					model: string;
					where: Where[];
					select?: string[] | undefined;
					join?: JoinConfig | undefined;
				}) {
					return withOperationContext(model, "findOne", async () => {
						const collection = resolveCollection(client, model);
						let query = withWhere(collection, model, where);
						if (select && select.length > 0) {
							query = query.select(...toColumnNames(model, select));
						}
						const joins = includeJoins(model, query, join);
						const row = (await joins.query.first()) as Record<string, unknown> | null;
						if (row) await joins.attach([row]);
						return row as T | null;
					});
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
					return withOperationContext(model, "findMany", async () => {
						const collection = resolveCollection(client, model);
						let query = withWhere(collection, model, where);
						if (select && select.length > 0) {
							query = query.select(...toColumnNames(model, select));
						}
						if (sortBy?.field) {
							// `sortBy.field` is the one field name the factory
							// does *not* pre-map (unlike `where[].field`), so
							// it must go through `getFieldName` here.
							const fieldName = getFieldName({ model, field: sortBy.field });
							query = query.orderBy((fields) => {
								const field = requireField(fields, fieldName, sortBy.field);
								return sortBy.direction === "desc" ? field.desc() : field.asc();
							});
						}
						// The factory already defaults a missing `limit` to
						// `advanced.database.defaultFindManyLimit ?? 100`, so
						// whatever arrives here is deliberate — including
						// `0`, which means "no rows" (SQL `LIMIT 0`), not "no
						// limit". Only a non-finite or negative value is
						// treated as "unbounded".
						if (Number.isFinite(limit) && limit >= 0) query = applyTake(query, limit);
						if (typeof offset === "number" && offset > 0) query = applySkip(query, offset);
						const joins = includeJoins(model, query, join);
						const rows = (await joins.query.all()) as Record<string, unknown>[];
						await joins.attach(rows);
						return rows as T[];
					});
				},

				async count({ model, where }) {
					return withOperationContext(model, "count", async () => {
						const collection = resolveCollection(client, model);
						const query = withWhere(collection, model, where);
						const result = await query.aggregate((aggregate) => ({
							count: aggregate.count(),
						}));
						// PostgreSQL returns `count(*)` as a bigint, which the
						// driver surfaces as a string — coerce rather than
						// handing Better Auth a string typed as `number`.
						const count = Number(result.count);
						if (!Number.isFinite(count)) {
							throw new BetterAuthError(
								`[prisma8] count on model "${model}" returned a non-numeric aggregate: ${String(result.count)}`,
							);
						}
						return count;
					});
				},

				async update<T>({
					model,
					where,
					update,
				}: {
					model: string;
					where: Where[];
					update: T;
				}) {
					// `update()` is natively single-row: even when the filter
					// matches many, Prisma 8 narrows by identity (a
					// `SELECT … LIMIT 1` over the current filters, then acts on
					// that row) and returns the row it changed, or `null`. That
					// is exactly Better Auth's contract, so it maps straight
					// across — no read-then-write guard needed. Use `updateMany`
					// for the fan-out case.
					return withOperationContext(model, "update", async () => {
						const collection = resolveCollection(client, model);
						const row = await withFilter(collection, model, where).updateFirst(
							update as Record<string, unknown>,
						);
						return (row ?? null) as T | null;
					});
				},

				async updateMany({ model, where, update }) {
					// `updateAndCount` is the bulk form that returns the
					// affected count directly; `updateAll` would re-read every
					// changed row only to discard them.
					return withOperationContext(model, "updateMany", async () => {
						const collection = resolveCollection(client, model);
						return withFilter(collection, model, where).updateAndCount(update);
					});
				},

				async delete({ model, where }) {
					// Single-row, like `update()` above. Matching nothing is not
					// an error — `delete()` resolves to `null` and the contract
					// returns `void`.
					await withOperationContext(model, "delete", async () => {
						const collection = resolveCollection(client, model);
						return withFilter(collection, model, where).deleteFirst();
					});
				},

				async deleteMany({ model, where }) {
					// `deleteAndCount` gives the affected count in one
					// statement. v0.1.0 emulated this with a `select('id')`
					// read plus a second delete inside a transaction, on the
					// assumption that `.delete()`'s return shape was
					// undocumented — it isn't, and the bulk forms exist.
					return withOperationContext(model, "deleteMany", async () => {
						const collection = resolveCollection(client, model);
						return withFilter(collection, model, where).deleteAndCount();
					});
				},

				async consumeOne<T>({
					model,
					where,
				}: {
					model: string;
					where: Where[];
				}) {
					return withOperationContext(model, "consumeOne", async () =>
						readThenGuardedWrite<T>(model, where, async (tx, target, guardedPredicate) => {
							const collection = resolveCollection(tx, model);
							// Under READ COMMITTED a concurrent consumer can read the same
							// row before either deletes it. Only the one whose delete
							// removed the row may have it.
							const deleted = await collection.where(guardedPredicate).deleteAndCount();
							return deleted === 1 ? (target as T) : null;
						}),
					);
				},

				async incrementOne<T>({
					model,
					where,
					increment,
					set,
				}: {
					model: string;
					where: Where[];
					increment: Record<string, number>;
					set?: Record<string, unknown> | undefined;
				}) {
					return withOperationContext(model, "incrementOne", async () => {
						// Compare-and-swap: the write only applies while the counters
						// still hold the values read, and a lost race is retried in a
						// fresh transaction. Without the comparison, two concurrent
						// calls both write the same total and one increment is lost.
						for (let attempt = 0; attempt < MAX_INCREMENT_ATTEMPTS; attempt++) {
							let raced = false;
							const row = await readThenGuardedWrite<T>(
								model,
								where,
								async (tx, target, guardedPredicate) => {
									const collection = resolveCollection(tx, model);
									const data: Record<string, unknown> = { ...(set ?? {}) };
									for (const [field, delta] of Object.entries(increment)) {
										const current = target[field];
										if (typeof current !== "number") {
											throw new BetterAuthError(
												`Cannot increment non-numeric field ${field} on ${model}.`,
											);
										}
										data[field] = current + delta;
									}
									const unchanged: PrismaNextPredicate = (fields, tools) =>
										and(
											guardedPredicate(fields, tools),
											...Object.keys(increment).map((field) =>
												requireField(fields, field).eq(
													toStorageValue(target[field], storageKindOf(model, field)),
												),
											),
										);
									const updated = await collection.where(unchanged).updateAndCount(data);
									if (updated !== 1) {
										raced = true;
										return null;
									}
									return (await collection.where(idEqPredicate(target["id"])).first()) as T | null;
								},
							);
							if (!raced) return row;
						}
						throw new BetterAuthError(
							`incrementOne on ${model} kept losing to concurrent writers. Retry the operation.`,
						);
					});
				},

				/**
				 * Powers `@better-auth/cli generate`, which resolves this
				 * adapter, hands us the fully-resolved schema (core models plus
				 * whatever the enabled plugins contributed) and writes whatever
				 * `code` we return.
				 *
				 * Unlike the v7 flow — where the CLI emits a `schema.prisma`
				 * that Prisma then migrates from — Prisma Next is
				 * contract-first, so the artifact is a `contract.prisma`. Feed
				 * it through Prisma's own pipeline afterwards
				 * (`prisma contract emit` → `migration plan` → `db migrate`).
				 *
				 * The existing file is read so a re-run appends only the models
				 * that are actually missing, leaving the user's own models and
				 * the contract header untouched. `node:fs` is imported lazily
				 * because this path only ever runs under the CLI — keeping it
				 * out of the module graph means the adapter itself stays
				 * usable on runtimes with no filesystem.
				 */
				async createSchema({ file, tables }) {
					const { createPrisma8Schema } = await import("./schema-generator");
					const { discoverContract } = await import("./contract-discovery");

					// Where the contract lives is the *project's* decision, not
					// ours: `prisma.config.ts` names the one contract source, and
					// its extension also selects the authoring mode. Defaulting
					// straight to `prisma/contract.prisma` would write a second,
					// competing contract next to a project whose real one is at,
					// say, `db/schema/contract.ts` — and Prisma requires exactly
					// one source of truth. An explicit `--output` still wins.
					const discovered = await discoverContract({
						...(file !== undefined ? { file } : {}),
					});

					return createPrisma8Schema({
						tables,
						provider: config.provider,
						usePlural: config.usePlural ?? false,
						// This core version has no `useNumberId` flag: an
						// auto-incrementing integer primary key is requested via
						// `generateId: "serial"` (the database, not Better Auth,
						// mints the id). Every other setting — a custom
						// generator, `"uuid"`, or `false` — keeps string ids.
						useNumberId:
							authOptions.advanced?.database?.generateId === "serial",
						// Mirrors `supportsUUIDs` below: on PostgreSQL the id
						// column gets a database-side `gen_random_uuid()`
						// default instead of Better Auth generating the UUID in
						// application code. Ignored on SQLite, where
						// `supportsUUIDs` stays `false` and Better Auth keeps
						// generating the id itself.
						useUUID:
							config.provider === "postgresql" &&
							authOptions.advanced?.database?.generateId === "uuid",
						idGenerator: config.idGenerator,
						// The schema `db.orm.<schema>` addresses is where the models go.
						namespace: config.schema,
						file: discovered.path,
						// PSL or the TypeScript builder — whichever the project
						// actually authors in. The config's contract extension is
						// what selects it, for Prisma and for us.
						mode: discovered.mode,
						...(discovered.requiredCapabilitiesInConfig ? { requiredCapabilitiesInConfig: true } : {}),
						...(discovered.existingSource !== undefined
							? { existingSchema: discovered.existingSource }
							: {}),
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
		// Every SQL target has a `Json` codec (`jsonb`/`json` on Postgres,
		// `json` on MySQL/MariaDB, JSON text on SQLite) that takes and returns
		// the parsed value, so the factory must not stringify it first.
		supportsJSON: true,
		// Same deal for `string[]` / `number[]`: PostgreSQL has native array
		// columns and Prisma Next spells them `field.text().many()`, which is
		// exactly what this package's schema and contract generators emit for
		// Postgres. The factory's default here is `false`, which would make it
		// JSON-*stringify* an array before handing it over — a `text` value
		// into a `text[]` column, which the ORM's array codec rejects with a
		// bare "Cannot read properties of undefined (reading 'codecId')". SQLite,
		// MySQL and MariaDB have no scalar lists; the generators fall back to a
		// serialized TEXT column, so `false` is the correct answer there.
		supportsArrays: config.provider === "postgresql",
		// On PostgreSQL, `advanced.database.generateId: "uuid"` now gets a
		// database-side `gen_random_uuid()` default (see `useUUID` in
		// `createSchema` above and `idExpressionFor` in the generators) rather
		// than Better Auth generating the UUID in application code — matching
		// what `@better-auth/kysely-adapter`, `@better-auth/drizzle-adapter`,
		// and `@better-auth/prisma-adapter` all declare for their Postgres
		// target. `false` elsewhere: nothing in this package's other lanes
		// emits a matching default, and declaring `true` without one would
		// have Better Auth omit the id from every insert while the database
		// has no default to fill it with, failing every create with a
		// not-null violation.
		supportsUUIDs: config.provider === "postgresql",
		supportsDates: true,
		supportsBooleans: true,
		// Every target can express a numeric primary key — `SERIAL`/`IDENTITY`
		// on PostgreSQL, `INTEGER PRIMARY KEY` (the rowid alias, which
		// auto-increments) on SQLite, `AUTO_INCREMENT` on MySQL/MariaDB — so
		// `advanced.database.generateId: "serial"` is supported on each. Reporting `false` for SQLite made
		// the factory reject that option and quietly fall back to string ids.
		supportsNumericIds: true,
		// The contract's `@onCreate(<generator>())` mints the id, so Better Auth
		// leaves it out of the insert (ids it forces, like the verification
		// digest, still pass through).
		disableIdGeneration: config.idGenerator !== undefined,
		transaction:
			(config.transaction ?? false)
				? (cb) =>
						runTransaction!((tx: PrismaNextTransactionContext) => {
							if (!lazyOptions) {
								// Reachable only if a caller grabs the factory
								// config and starts a transaction before
								// Better Auth has initialised the adapter.
								throw new BetterAuthError(
									"[prisma8] adapter.transaction(...) was called before the adapter was initialised with Better Auth options. Pass the adapter to `betterAuth({ database })` first.",
								);
							}
							const adapter = createAdapterFactory({
								// Nested calls must not open a second
								// transaction; `createCustomAdapter(tx, true)`
								// makes the single-row helpers reuse this one.
								config: { ...factoryConfig, transaction: false },
								adapter: createCustomAdapter(tx, true),
							})(lazyOptions);
							return cb(adapter);
						})
				: false,
	};

	const adapterOptions: AdapterFactoryOptions = {
		config: factoryConfig,
		adapter: createCustomAdapter(db),
	};

	const adapter = createAdapterFactory(adapterOptions);
	return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
		lazyOptions = options;
		const instance = adapter(options);
		registerContractCheck(instance, {
			...config,
			contract: (db as { contract?: unknown }).contract,
			options,
		});
		return instance;
	};
};

// Re-exported so tests (and consumers writing their own runtime shims) can
// reference the exact `Where` shape the factory hands this adapter.
export type { CleanedWhere };
