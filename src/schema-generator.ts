import type {
	BetterAuthDBSchema,
	DBFieldAttribute,
	DBTableIndex,
} from "@better-auth/core/db";
import type { DBAdapterSchemaCreation } from "@better-auth/core/db/adapter";
import { BetterAuthError } from "@better-auth/core/error";
import type { ContractAuthoringMode } from "./contract-discovery";
import { modeFromExtension } from "./contract-discovery";
import { parsePslBlocks } from "./psl-document";
import { mergePslContract } from "./psl-merge";
import { mergeTypeScriptContract } from "./typescript-contract-merge";
import { builderModuleFor, generateContractTypeScript } from "./typescript-contract-generator";

/**
 * Last-resort fallback only — **not** how the contract path is normally
 * decided.
 *
 * A Prisma 8 project declares exactly one contract source, and
 * `prisma.config.ts` names it (`contract: "./prisma/contract.prisma"`). That
 * path is the project's decision, and it can be anywhere: `db/schema/`, the
 * repo root, a `.ts` file rather than a `.prisma` one. Resolving it is
 * `discoverContract()`'s job in `./contract-discovery`, which the adapter's
 * `createSchema` calls before it gets here — writing to a hardcoded path
 * would plant a second, competing contract beside the project's real one.
 *
 * This constant is what `discoverContract` itself falls back to when there is
 * no config, no `--output`, and no contract file already on disk: it matches
 * what `create-prisma` scaffolds, so it is the right guess for a fresh
 * project. It stays exported because the generator can be called directly,
 * without an adapter or a project around it.
 */
export const DEFAULT_CONTRACT_PATH = "prisma/contract.prisma";

export interface GenerateContractOptions {
	/** The resolved Better Auth schema (`getAuthTables(options)`). */
	tables: BetterAuthDBSchema;
	/**
	 * Which target the contract is for. Prisma Next configures the
	 * provider in `prisma.config.ts`, not in the contract, so this only
	 * changes *type* selection here (scalar lists are Postgres-only, and
	 * MySQL/MariaDB strings are `varchar(191)` or `TEXT` — see
	 * `isUnboundedText`); MongoDB stores ids under `_id` and has no defaults or
	 * referential actions).
	 */
	provider: "postgresql" | "sqlite" | "mysql" | "mariadb" | "mongodb";
	/** Mirrors `Prisma8AdapterConfig.usePlural`. @default false */
	usePlural?: boolean | undefined;
	/** Path the user passed to `generate`. @default DEFAULT_CONTRACT_PATH */
	file?: string | undefined;
	/** Existing `contract.prisma` source, when merging into a user's file. */
	existingSchema?: string | undefined;
	/**
	 * Mirrors `advanced.database.useNumberId`. Better Auth's `id` column is
	 * not part of `tables[x].fields`, so the caller has to tell us which of
	 * the two id shapes to emit. `false` emits an application-generated
	 * `String @id`; `true` emits `Int @id @default(autoincrement())`.
	 * @default false
	 */
	useNumberId?: boolean | undefined;
	/**
	 * Mirrors `advanced.database.generateId === "uuid"` combined with the
	 * adapter's `supportsUUIDs: true` on PostgreSQL. Emits
	 * `String @id @onCreate(uuid(7))` instead of a bare `String @id` — the ORM
	 * runtime mints a time-ordered (v7) UUID before the insert, instead of
	 * Better Auth generating one in application code.
	 *
	 * `uuid(7)` is a registered default function on the Postgres target
	 * (`postgresDefaultFunctionRegistryEntries` in
	 * `@prisma/orm-target-postgres`'s control adapter — confirmed by reading
	 * that source directly, since `uuid(7)` never appears in Prisma 8's
	 * published docs), and it lowers to the exact same
	 * `{ kind: "generator", id: "uuidv7" }` representation as the TypeScript
	 * builder's `field.column(type.UuidString()).id().onCreate(gen.uuid(7))` (see
	 * `typescript-contract-generator.ts`'s `idExpressionFor`), so the two
	 * authoring modes generate ids identically.
	 *
	 * Kept a `String` column (not a native `Uuid` type) deliberately: every
	 * foreign key Better Auth declares is typed `String` (it never sees the
	 * referenced column's real type). This does *not* need the same
	 * foreign-key override `useNumberId` needs below — verified directly that
	 * Postgres's "character" type family (which is what this actually
	 * resolves to on the Postgres target) interoperates with plain `String`
	 * foreign keys for both the FK constraint and equality lookups, unlike
	 * `Int` vs `String`, which Postgres rejects outright.
	 * Ignored if `useNumberId` is also `true` — the two are driven by the same
	 * mutually exclusive `generateId` setting and should never both be set.
	 * @default false
	 */
	useUUID?: boolean | undefined;
	/**
	 * MongoDB only: store ids (and the foreign keys that reference them) as
	 * `String` rather than `ObjectId`. Needed when Better Auth's ids are not
	 * ObjectId hex strings — `generateId: "uuid"` or a custom generator.
	 * @default false
	 */
	useStringId?: boolean | undefined;
	/**
	 * Mirrors `Prisma8AdapterConfig.idGenerator`: the ORM runtime mints the id
	 * with this generator on create (`String @id @onCreate(ulid())`). Ignored
	 * when `useNumberId` or `useUUID` is set.
	 *
	 * A `String` (`text`) column, not the `Ulid`/`Cuid2`/… `char(n)` aliases:
	 * Better Auth still writes some ids itself (`forceAllowId`, e.g. the
	 * deterministic verification id, a 32-character base64url digest), and a
	 * `char(26)` column would reject them. Foreign keys stay `String` too.
	 */
	idGenerator?: "cuid2" | "ulid" | "nanoid" | "ksuid" | undefined;
	/**
	 * Mirrors `Prisma8AdapterConfig.schema`. A Postgres schema other than
	 * `public` (the default namespace) puts the models in
	 * `namespace <name> { … }`, which is where `db.orm.<name>` finds them.
	 */
	namespace?: string | undefined;
	/**
	 * Whether `prisma.config.ts` already lists `requiredCapabilities` beside the
	 * contract path (`DiscoveredContract.requiredCapabilitiesInConfig`). Prisma
	 * refuses a contract that states them in both places, so a new PSL contract
	 * then leaves out its `capabilities` block.
	 * @default false
	 */
	requiredCapabilitiesInConfig?: boolean | undefined;
}

/**
 * The lists a new contract's `capabilities` block includes, which Prisma 8
 * requires on every SQL database (MongoDB has none). Each is the oldest version
 * Prisma supports: nothing generated here needs a newer one, and a list the
 * database cannot provide is refused when the contract is signed.
 */
const CAPABILITY_LISTS: Record<GenerateContractOptions["provider"], readonly string[]> = {
	postgresql: ["postgres15", "postgresDriver"],
	sqlite: ["sqlite3_38", "sqliteDriver"],
	mysql: ["mysql8_4", "mysqlDriver"],
	mariadb: ["mariadb10_11", "mariadbDriver"],
	mongodb: [],
};

/** Each `idGenerator`'s PSL call; the TypeScript builder writes `gen.<call>`. */
export const ID_GENERATOR_CALLS = {
	cuid2: "cuid(2)",
	ulid: "ulid()",
	nanoid: "nanoid()",
	ksuid: "ksuid()",
} as const;

/**
 * Enum members for Better Auth's literal values. A member *name* must be an
 * identifier, but its stored value is any string (`pending_approval =
 * "pending-approval"`), so the name is a sanitized, de-duplicated form of the
 * value and the value is stored verbatim.
 */
export function enumMembersFor(values: readonly string[]): [string, string][] {
	const taken = new Set<string>();
	return values.map((value) => {
		let name = value.replace(/[^A-Za-z0-9_]/g, "_");
		if (!/^[A-Za-z_]/.test(name)) name = `_${name}`;
		const base = name;
		for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
		taken.add(name);
		return [name, value];
	});
}

/**
 * Prisma Next referential actions. Better Auth spells its `onDelete` values
 * as lowercase, space-separated strings; Prisma spells them PascalCase.
 */
const REFERENTIAL_ACTIONS: Record<string, string> = {
	"no action": "NoAction",
	restrict: "Restrict",
	cascade: "Cascade",
	"set null": "SetNull",
	"set default": "SetDefault",
};

/**
 * Mirrors `toContractModelName` in `src/prisma8-adapter.ts` exactly — that
 * function is what resolves a Better Auth model name to a `db.orm.<Model>`
 * root at runtime, so the contract this generator emits has to agree with it
 * character for character. Note it is a *first-letter uppercase*, not a
 * general PascalCase: a custom `modelName: "auth_user"` becomes `Auth_user`,
 * not `AuthUser`.
 *
 * Also note what gets capitalized: Better Auth's adapter factory applies
 * `getModelName` (custom `modelName` + `usePlural`) *before* handing the name
 * to the adapter, so the contract model is derived from the physical table
 * name, and `@@map` then pins that same physical name as the table.
 */
function toContractModelName(model: string): string {
	return model.length === 0 ? model : model[0]!.toUpperCase() + model.slice(1);
}

function lowerFirst(value: string): string {
	return value.length === 0 ? value : value[0]!.toLowerCase() + value.slice(1);
}

/** The physical table name Better Auth will address this model by. */
function tableNameFor(
	modelKey: string,
	table: BetterAuthDBSchema[string],
	usePlural: boolean,
): string {
	const base = table.modelName || modelKey;
	return usePlural ? `${base}s` : base;
}

/**
 * The physical column name. This doubles as the *contract field name*: the
 * adapter resolves fields through `getFieldName` (which returns the physical
 * `fieldName`) and then indexes the ORM field proxy with it, so the contract
 * must declare fields under their physical names for `.where((u) => u.x…)` to
 * resolve. `@map` is still emitted when the logical and physical names differ,
 * so the mapping stays visible (and pinned) in the contract.
 */
function columnNameFor(fieldKey: string, field: DBFieldAttribute): string {
	return field.fieldName || fieldKey;
}

export interface EmittedField {
	name: string;
	type: string;
	attributes: string[];
	/** Trailing `// …` note, without the slashes. */
	note?: string | undefined;
	/** Required, with no database default to fill existing rows. */
	needsValue?: boolean | undefined;
	/** The literal-union values and the default of a field typed by an enum. */
	enum?: { name: string; members: [string, string][]; defaultValue?: unknown } | undefined;
	/** On both sides of a relation: the foreign key behind it. */
	relation?: EmittedRelation | undefined;
}

export interface EmittedRelation {
	/** Contract name of the model holding the foreign key, and that column. */
	from: string;
	column: string;
	/** Contract name of the referenced model, and the column referenced. */
	to: string;
	targetColumn: string;
	/** Set when Prisma needs a name to tell two relations apart. */
	name?: string | undefined;
	/** A referential action, where the provider has them. */
	onDelete?: string | undefined;
}

export interface EmittedIndex {
	columns: string[];
	unique: boolean;
	/** The physical name, when Better Auth declares one. */
	map?: string | undefined;
}

export interface ResolvedModel {
	/** Better Auth's logical schema key, e.g. `user`. */
	key: string;
	/** Physical table name, e.g. `users`. */
	tableName: string;
	/** Contract model name, e.g. `Users`. */
	contractName: string;
	fields: EmittedField[];
	indexes: EmittedIndex[];
	/** Back-relation fields other models contribute to this one. */
	backRelations: EmittedField[];
}

/**
 * MySQL/MariaDB only: whether a string column is `TEXT` instead of `String`'s
 * default `varchar(191)`. MySQL cannot index `TEXT` (Prisma writes no prefix
 * length, so `db migrate` fails) nor give it a literal default, so — like
 * Better Auth's own MySQL migrations — only a string that no key, index,
 * sort or default touches is `TEXT`, which holds the values longer than 191
 * characters (tokens, user agents, URLs). `indexed` is membership in one of
 * the table's composite indexes.
 */
export function isUnboundedText(
	field: DBFieldAttribute,
	provider: GenerateContractOptions["provider"],
	indexed: boolean,
): boolean {
	const literalDefault =
		field.defaultValue !== undefined && typeof field.defaultValue !== "function";
	return (
		(provider === "mysql" || provider === "mariadb") &&
		!(indexed || field.unique || field.index || field.references || field.sortable || literalDefault)
	);
}

/**
 * The Prisma scalar for a Better Auth field type, plus an optional note when
 * the provider forces a lossy choice.
 */
function scalarTypeFor(
	field: DBFieldAttribute,
	provider: GenerateContractOptions["provider"],
	indexed: boolean,
): { type: string; note?: string | undefined; isList: boolean } {
	const type = field.type;

	// `Array<LiteralString>` — a string-literal union (e.g. ["active","revoked"]).
	// On Postgres `resolveModels` turns it into a text enum before this runs;
	// SQLite has no CHECK constraints for an enum, so it stays `String` there
	// and the allowed values are recorded in a comment.
	if (Array.isArray(type)) {
		return {
			type: "String",
			note: `one of: ${type.join(", ")}`,
			isList: false,
		};
	}

	const text = provider === "mysql" || provider === "mariadb" ? "String(storage: text)" : "String";
	switch (type) {
		case "string":
			return { type: isUnboundedText(field, provider, indexed) ? text : "String", isList: false };
		case "number":
			// A bare `BigInt` takes and returns a JS `bigint`; Better Auth uses numbers.
			return { type: field.bigint ? "BigInt(as: number)" : "Int", isList: false };
		case "boolean":
			return { type: "Boolean", isList: false };
		case "date":
			return { type: "DateTime", isList: false };
		case "json":
			// A convenience type on every SQL target. On Postgres bare `Json` is a
			// `json` column (no equality, index or unique), so ask for `jsonb`,
			// matching the TypeScript generator's `type.Jsonb()`.
			return provider === "postgresql"
				? { type: "Json(storage: jsonb)", isList: false }
				: { type: "Json", isList: false };
		case "string[]":
		case "number[]": {
			const element = type === "string[]" ? "String" : "Int";
			// Scalar lists exist only on Postgres and MongoDB.
			return provider === "postgresql" || provider === "mongodb"
				? { type: `${element}[]`, isList: true }
				: {
						type: text,
						note: `${type} — ${provider} has no scalar lists; stored as a serialized TEXT value`,
						isList: false,
					};
		}
		default: {
			// Exhaustive over the documented `DBFieldType` union. A future core
			// release adding a type lands here rather than emitting nothing.
			const exhaustive: never = type;
			throw new Error(
				`Unsupported Better Auth field type: ${String(exhaustive)}`,
			);
		}
	}
}

/**
 * Renders a literal `defaultValue` as a Prisma `@default(...)`.
 *
 * Better Auth's own doc comment says `defaultValue` "will not create a default
 * value on the database level" — it applies it at write time. We still emit
 * `@default(...)` for *literal* primitives, because a literal is exactly the
 * thing a column default can express, and having it in the contract means a
 * column added by a later migration backfills instead of failing on existing
 * rows. Thunks (`() => new Date()`, `() => crypto.randomUUID()`) are never
 * called at generate time and never emitted — their value is per-write and
 * not a column default.
 */
function defaultAttributeFor(field: DBFieldAttribute): string | undefined {
	const value = field.defaultValue;
	if (typeof value === "function") return undefined;
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return `@default(${value})`;
	if (typeof value === "number") return `@default(${value})`;
	if (typeof value === "string") return `@default(${JSON.stringify(value)})`;
	// Dates, arrays and JSON documents have no portable literal spelling in
	// PSL; leave them to Better Auth's write-time default.
	return undefined;
}

export function renderIndex(index: EmittedIndex): string {
	const columns = index.columns.join(", ");
	// `map:` names the physical constraint/index in the database, which is
	// what `DBTableIndex.name` documents ("portable database index name of at
	// most 63 UTF-8 bytes"). `name:` would only rename the client-side field.
	const mapArgument = index.map ? `, map: ${JSON.stringify(index.map)}` : "";
	return `${index.unique ? "@@unique" : "@@index"}([${columns}]${mapArgument})`;
}

/** The `@relation` of the side that holds the foreign key. */
export function renderRelation(relation: EmittedRelation): string {
	const name = relation.name ? `${JSON.stringify(relation.name)}, ` : "";
	const onDelete = relation.onDelete ? `, onDelete: ${relation.onDelete}` : "";
	return `@relation(${name}fields: [${relation.column}], references: [${relation.targetColumn}]${onDelete})`;
}

/**
 * Resolves every table into the fields/attributes that will be emitted,
 * including the relation fields that one model contributes to another.
 */
function resolveModels(opts: GenerateContractOptions): ResolvedModel[] {
	const { tables, provider } = opts;
	const usePlural = opts.usePlural ?? false;
	const useNumberId = opts.useNumberId ?? false;
	const useUUID = !useNumberId && (opts.useUUID ?? false);
	const mongo = provider === "mongodb";
	// MongoDB: Better Auth's default ids are ObjectId hex strings, stored as
	// ObjectIds under `_id` — the same layout as its own mongodbAdapter.
	const idType = useNumberId ? "Int" : mongo && !opts.useStringId ? "ObjectId" : "String";
	const idGenerator = mongo || useNumberId || useUUID ? undefined : opts.idGenerator;

	const keys = Object.keys(tables);
	// Deterministic model order: Better Auth's own `order` first (user=1,
	// session=2, account=3, verification=4), then the declaration order of the
	// remaining plugin tables. Stable for identical input, so the emitted file
	// is byte-identical across runs and diffs cleanly.
	const orderedKeys = keys
		.map((key, index) => ({ key, index }))
		.sort((a, b) => {
			const orderA = tables[a.key]!.order ?? Number.MAX_SAFE_INTEGER;
			const orderB = tables[b.key]!.order ?? Number.MAX_SAFE_INTEGER;
			if (orderA !== orderB) return orderA - orderB;
			return a.index - b.index;
		})
		.map((entry) => entry.key);

	const models = new Map<string, ResolvedModel>();
	for (const key of orderedKeys) {
		const table = tables[key]!;
		// A table opted out of migrations owns its own DDL; emitting a model
		// for it would make `prisma migrate` try to manage it anyway.
		if (table.disableMigrations) continue;
		const tableName = tableNameFor(key, table, usePlural);
		models.set(key, {
			key,
			tableName,
			contractName: toContractModelName(tableName),
			fields: [
				{
					name: "id",
					type: idType,
					needsValue: true,
					attributes: mongo
						? ["@id", '@map("_id")']
						: useNumberId
							? ["@id", "@default(autoincrement())"]
							: useUUID
								? ["@id", "@onCreate(uuid(7))"]
								: idGenerator
									? ["@id", `@onCreate(${ID_GENERATOR_CALLS[idGenerator]})`]
									: ["@id"],
					note:
						!mongo && (useNumberId || useUUID || idGenerator)
							? undefined
							: "id is generated by Better Auth, not the database",
				},
			],
			indexes: [],
			backRelations: [],
		});
	}

	const columnResolverFor = (modelKey: string) => (logicalField: string) => {
		if (logicalField === "id") return "id";
		const attribute = tables[modelKey]?.fields[logicalField];
		return attribute ? columnNameFor(logicalField, attribute) : logicalField;
	};

	for (const key of orderedKeys) {
		const model = models.get(key);
		if (!model) continue;
		const table = tables[key]!;
		const fieldIndexes: EmittedIndex[] = [];
		const inCompositeIndex = new Set((table.indexes ?? []).flatMap((index) => index.fields));
		const relationFields: EmittedField[] = [];

		// Prisma requires an explicit `@relation("Name", ...)` — matched on
		// both sides — whenever a model has more than one relation to the
		// *same* target model (verified against Prisma's own documented rule:
		// "Ambiguous relation detected" / "Ambiguous self relation detected").
		// Two distinct target models each getting one relation is never
		// ambiguous (e.g. Session -> User and Account -> User don't collide
		// with each other), so this is a per-target count, not a per-model
		// one. A self-relation is *always* ambiguous even with a single field,
		// because Prisma still sees two endpoints (the scalar side and the
		// inferred list side) on the same model. Counted in its own pass
		// because a field processed early can't otherwise know a later field
		// will collide with it.
		const targetCounts = new Map<string, number>();
		for (const field of Object.values(table.fields)) {
			if (!field.references) continue;
			targetCounts.set(
				field.references.model,
				(targetCounts.get(field.references.model) ?? 0) + 1,
			);
		}
		const needsRelationName = (targetModelKey: string) =>
			targetModelKey === key || (targetCounts.get(targetModelKey) ?? 0) > 1;

		for (const [fieldKey, field] of Object.entries(table.fields)) {
			const column = columnNameFor(fieldKey, field);
			const scalar = scalarTypeFor(field, provider, inCompositeIndex.has(fieldKey));
			const attributes: string[] = [];
			let enumMembers: [string, string][] | undefined;
			let enumType: EmittedField["enum"];
			if (Array.isArray(field.type) && provider === "postgresql") {
				// A text enum: the column stays `text` holding Better Auth's exact
				// strings, and Prisma adds a CHECK that it is one of them.
				const name = `${model.contractName}${column[0]!.toUpperCase()}${column.slice(1)}`;
				enumMembers = enumMembersFor(field.type);
				enumType = { name, members: enumMembers, defaultValue: field.defaultValue };
				scalar.type = name;
				scalar.note = undefined;
			}

			// SQL Prisma rejects an optional scalar list (`String[]?`), so the `?`
			// only applies to non-list types there; Mongo PSL accepts it.
			const optional = field.required === false && (!scalar.isList || mongo);
			if (field.unique) attributes.push("@unique");
			// An enum field's default names the member, not the stored value. Mongo PSL
			// has no `@default`; Better Auth applies it on write anyway.
			const member = enumMembers?.find(([, value]) => value === field.defaultValue);
			const defaultAttribute = mongo
				? undefined
				: member
					? `@default(${member[0]})`
					: defaultAttributeFor(field);
			if (defaultAttribute) attributes.push(defaultAttribute);
			// `onUpdate` is documented as creating a database-level on-update
			// trigger: `now` on both create and update (Prisma 8 removed `@updatedAt`).
			if (field.onUpdate && scalar.type === "DateTime") {
				attributes.push("@onCreate(now())", "@onUpdate(now())");
			}
			if (column !== fieldKey) {
				attributes.push(`@map(${JSON.stringify(column)})`);
			}

			const notes: string[] = [];
			if (scalar.note) notes.push(scalar.note);
			if (typeof field.defaultValue === "function") {
				notes.push("default is computed by Better Auth on write");
			}
			if (field.sortable) {
				// Postgres `text` already sorts and indexes fine; recording the
				// hint rather than emitting `@db.VarChar(n)` avoids inventing a
				// length the schema never specified.
				notes.push("sortable");
			}

			// The foreign-key side of a relation: the FK scalar is the field
			// being built here; the `@relation` field goes after all scalars,
			// and the matching list field lands on the referenced model.
			const references = field.references;
			const target = references ? models.get(references.model) : undefined;
			if (references && !target) {
				// The referenced table is disabled or absent — note it on the FK
				// column rather than emitting a dangling relation.
				notes.push(
					`references ${references.model}.${references.field} (model not emitted)`,
				);
			} else if (references && target) {
				// Better Auth always declares foreign keys as `type: "string"`,
				// even under `useNumberId`, because it never sees the column
				// type. Prisma requires the FK scalar to match the referenced
				// column exactly, so the id type wins here.
				if (references.field === "id") scalar.type = idType;
				const action =
					REFERENTIAL_ACTIONS[references.onDelete ?? "cascade"] ?? "Cascade";
				const targetColumn = columnResolverFor(references.model)(
					references.field,
				);

				// `userId` -> `user`; anything else falls back to the target
				// model name so the field is still readable.
				const stem = column.endsWith("Id")
					? column.slice(0, -2)
					: lowerFirst(target.contractName);
				const taken = new Set(
					[...model.fields, ...relationFields].map((f) => f.name),
				);
				let relationName =
					stem.length > 0 ? stem : lowerFirst(target.contractName);
				if (taken.has(relationName) || relationName === column) {
					relationName = `${relationName}Ref`;
				}

				// The disambiguation name Prisma requires whenever this model
				// has more than one relation to `target` — including a
				// self-relation, which always needs one. Keyed by FK column
				// (unique within a model by definition) rather than just the
				// model name, so two relations between the *same* pair (e.g.
				// an audit table's `actorId` and `subjectId`, both -> `user`)
				// get genuinely distinct names — reusing one name for both
				// would fail to disambiguate them from each other. Passed
				// verbatim to the matching back-relation below, so both sides
				// agree, which is Prisma's actual requirement.
				const relation: EmittedRelation = {
					from: model.contractName,
					column,
					to: target.contractName,
					targetColumn,
					name: needsRelationName(references.model) ? `${model.contractName}_${column}` : undefined,
					// MongoDB has no foreign keys, so Mongo PSL takes no referential action.
					onDelete: mongo ? undefined : action,
				};

				relationFields.push({
					name: relationName,
					type: `${target.contractName}${optional ? "?" : ""}`,
					attributes: [renderRelation(relation)],
					relation,
				});

				// A unique FK is a one-to-one: Prisma wants a single optional
				// back-reference (`Model?`), which `include`s as cardinality 1:1.
				const oneToOne = field.unique === true;
				target.backRelations.push({
					name: backRelationName(target, model.tableName, column, oneToOne),
					type: `${model.contractName}${oneToOne ? "?" : "[]"}`,
					attributes: relation.name ? [`@relation(${JSON.stringify(relation.name)})`] : [],
					relation,
				});
			}

			model.fields.push({
				name: column,
				type: `${scalar.type}${optional ? "?" : ""}`,
				attributes,
				note: notes.length > 0 ? notes.join("; ") : undefined,
				needsValue: field.required !== false && !defaultAttribute,
				enum: enumType,
			});

			if (field.index) fieldIndexes.push({ columns: [column], unique: false });
		}

		model.fields.push(...relationFields);

		const resolveColumn = columnResolverFor(key);
		for (const index of table.indexes ?? []) {
			model.indexes.push({
				columns: index.fields.map(resolveColumn),
				unique: index.unique === true,
				map: index.name,
			});
		}
		// Field-level `index: true` after table-level indexes, so a table that
		// declares both still emits in a fixed order.
		model.indexes.push(...fieldIndexes);
	}

	return orderedKeys
		.map((key) => models.get(key))
		.filter((model): model is ResolvedModel => model !== undefined);
}

/**
 * Names the list field on the referenced model. Two models can be joined more
 * than once (e.g. an audit table with `actorId` and `subjectId` both pointing
 * at `user`), so a collision falls back to including the FK column. A
 * one-to-one back-reference is singular.
 */
function backRelationName(
	target: ResolvedModel,
	referencingTableName: string,
	fkColumn: string,
	oneToOne = false,
): string {
	const base = lowerFirst(referencingTableName);
	const plural = oneToOne || base.endsWith("s") ? base : `${base}s`;
	const taken = new Set([
		...target.fields.map((f) => f.name),
		...target.backRelations.map((f) => f.name),
	]);
	if (!taken.has(plural)) return plural;
	return `${plural}_${fkColumn}`;
}

/** Renders fields as column-aligned lines, Prisma-format style. */
export function renderFields(
	fields: readonly EmittedField[],
	indent: string,
	minimumWidths: { name: number; type: number } = { name: 0, type: 0 },
): string[] {
	const nameWidth = Math.max(minimumWidths.name, ...fields.map((f) => f.name.length));
	const typeWidth = Math.max(minimumWidths.type, ...fields.map((f) => f.type.length));

	return fields.map((field) => {
		const head = `${indent}${field.name.padEnd(nameWidth)} ${field.type.padEnd(
			typeWidth,
		)}`;
		const tail = [
			field.attributes.join(" "),
			field.note ? `// ${field.note}` : "",
		]
			.filter((part) => part.length > 0)
			.join(" ");
		return (tail.length > 0 ? `${head} ${tail}` : head).replace(/\s+$/, "");
	});
}

function renderModel(model: ResolvedModel): string {
	const blockAttributes = [
		...model.indexes.map(renderIndex),
		`@@map(${JSON.stringify(model.tableName)})`,
	].map((attribute) => `  ${attribute}`);

	return [
		`model ${model.contractName} {`,
		...renderFields([...model.fields, ...model.backRelations], "  "),
		"",
		...blockAttributes,
		"}",
	].join("\n");
}

/** An enum block: a `text` column holding each member's value verbatim. */
function renderEnum(e: { name: string; members: [string, string][] }): string {
	const width = Math.max(...e.members.map(([name]) => name.length));
	return [
		`enum ${e.name} {`,
		'  @@type("pg/text@1")',
		...e.members.map(([name, value]) => `  ${name.padEnd(width)} = ${JSON.stringify(value)}`),
		"}",
	].join("\n");
}

/**
 * The enum blocks, then the model blocks, inside `namespace <name> { … }`
 * unless that is `public`. Enums stay top-level: Prisma refuses an enum
 * inside a namespace (`PSL_ENUM_NAMESPACE_NOT_SUPPORTED`).
 */
export function renderModels(
	models: ResolvedModel[],
	namespace: string | undefined,
	enums = models.flatMap((model) => model.fields.flatMap((field) => field.enum ?? [])),
): string {
	if (models.length === 0) return enums.map(renderEnum).join("\n\n");
	let body = models.map(renderModel).join("\n\n");
	if (namespace !== undefined && namespace !== "public") {
		body = `namespace ${namespace} {\n${body.replace(/^(?=.)/gm, "  ")}\n}`;
	}
	return [...enums.map(renderEnum), body].join("\n\n");
}

const HEADER = [
	// Prisma 8 only reads a `.prisma` file whose literal first line is this.
	"// use prisma-8",
	"// Generated by better-auth-adapter-prisma8 via `npx auth generate`.",
	"//",
	"// This is a Prisma Next (Prisma 8) data contract. Unlike a Prisma 7",
	"// `schema.prisma` it declares no `datasource` or `generator` block: the",
	"// provider and connection are configured in `prisma.config.ts`, and the",
	"// artifacts come from `npx prisma contract emit`.",
	"//",
	"// Model names are the PascalCase form of Better Auth's table names, because",
	"// that is how the adapter addresses them (`db.orm.User`); `@@map` pins the",
	"// physical table name Better Auth expects.",
].join("\n");

/** The `capabilities` block Prisma 8 refuses a SQL contract without, one list per line. */
function renderCapabilities(opts: GenerateContractOptions): string {
	const lists = opts.requiredCapabilitiesInConfig ? [] : CAPABILITY_LISTS[opts.provider];
	if (lists.length === 0) return "";
	return ["capabilities {", ...lists.map((list) => `  +${list}`), "}", "", ""].join("\n");
}

/** Model names an existing contract declares in the namespace being generated. */
function existingModelNames(schema: string, namespace = "public"): Set<string> {
	return new Set(
		parsePslBlocks(schema)
			.filter((block) => block.keyword === "model" && !block.mixin)
			.filter((block) => (block.namespace ?? "public") === namespace)
			.map((block) => block.name),
	);
}

/**
 * Renders the contract source.
 *
 * With no `existingSchema` this is a complete, self-contained contract
 * (header + every model). With an `existingSchema` it renders *only* the
 * models that file is missing, so the caller can append them and keep the
 * user's own header and hand-written models intact — returns `""` when
 * nothing is missing. Fields missing from a model the file already has are not
 * part of that text; `createPrisma8Schema` returns the whole merged file.
 */
export function generateContractPrisma(opts: GenerateContractOptions): string {
	const models = resolveModels(opts);

	if (opts.existingSchema === undefined) {
		const body = `${renderCapabilities(opts)}${renderModels(models, opts.namespace)}`.trimEnd();
		return body === "" ? `${HEADER}\n` : `${HEADER}\n\n${body}\n`;
	}

	const present = existingModelNames(opts.existingSchema, opts.namespace);
	const missing = models.filter((model) => !present.has(model.contractName));
	if (missing.length === 0) return "";

	// Back-relations that belong on a model the user already has can't be
	// appended into that (existing) block, so they're called out instead of
	// being silently dropped.
	const orphanedBackRelations: string[] = [];
	for (const model of models) {
		if (!present.has(model.contractName)) continue;
		for (const backRelation of model.backRelations) {
			if (!missing.some((m) => backRelation.type.startsWith(m.contractName))) {
				continue;
			}
			orphanedBackRelations.push(
				`//   model ${model.contractName} { ${backRelation.name} ${backRelation.type} }`,
			);
		}
	}

	const preamble = [
		"// Added by better-auth-adapter-prisma8 via `npx auth generate`.",
	];
	if (orphanedBackRelations.length > 0) {
		preamble.push(
			"// Add these back-relation fields to your existing models by hand — they",
			"// belong inside model blocks this file already declares:",
			...orphanedBackRelations,
		);
	}

	return `${preamble.join("\n")}\n\n${renderModels(missing, opts.namespace)}\n`;
}

/**
 * The `createSchema` hook's return value.
 *
 * **`append` is dead — do not rely on it.** `DBAdapterSchemaCreation` (and
 * its docstring) suggest `append: true` makes the CLI append `code` to an
 * existing file. It does not. Read from the installed
 * `@better-auth/cli@1.4.21` package itself
 * (`dist/index.mjs`'s `generate` command and
 * `dist/generators-*.mjs`'s `generateSchema`), not from any doc:
 *
 * - `generateSchema()` for a custom adapter reads back only `{ code, path,
 *   overwrite }` from `createSchema(...)` — `append` is never even
 *   destructured.
 * - The CLI's own write path is unconditional: whenever `code` is non-empty
 *   it ends in exactly one `fs.writeFile(path, code)`. There is a dead
 *   `else fs.appendFile(...)` branch, but it sits inside `if (schema.overwrite)`
 *   — already-true by the time it's reached — so it can never run.
 *
 * So **`code` must always be the complete file to write**, never a
 * fragment, whenever it is non-empty — matching how the built-in
 * `generatePrismaSchema` behaves: it merges the missing models into the
 * existing schema *text* itself before returning, and sets
 * `overwrite: schemaExists && changed`. This function does the same:
 *
 * - Nothing missing → `code: ""` (the CLI prints "already up to date").
 * - No existing file → `code` is the complete new contract, `overwrite:
 *   false` (matches the CLI's non-`overwrite` prompt wording — "Do you want
 *   to generate the schema…" rather than "already exists, overwrite?").
 * - An existing **PSL** file with missing models or fields → `code` is the
 *   existing text with them inserted (`mergePslContract` in `./psl-merge`),
 *   `overwrite: true`. Safe: the returned `code` already contains everything.
 *   What cannot be inserted safely is thrown as an error that lists it.
 * - An existing **TypeScript** file with missing models → attempts a
 *   structural merge via `mergeTypeScriptContract` (`./typescript-contract-merge`),
 *   which parses the file with the real TypeScript compiler API and only ever
 *   returns `code` when it can identify, with certainty, exactly where every
 *   new declaration and relation belongs. When the file's shape doesn't match
 *   what that merger can safely reason about, it reports why instead of
 *   guessing, and this function falls back to throwing — never returning a
 *   fragment as `code`. Returning a fragment here is exactly the bug this
 *   comment exists to prevent — it silently replaces the user's real
 *   contract with only the newly-added models. The thrown error names what's
 *   missing (and why the auto-merge declined) and includes the snippet to
 *   paste in by hand.
 */
export async function createPrisma8Schema(
	opts: GenerateContractOptions & { mode?: ContractAuthoringMode | undefined },
): Promise<DBAdapterSchemaCreation> {
	// Prisma 8 has two authoring modes, and a project uses exactly one. The
	// caller normally resolves it from `prisma.config.ts` (see
	// `discoverContract`); falling back to the file extension keeps direct
	// callers working, since that is what selects the mode for Prisma too.
	const path = opts.file || DEFAULT_CONTRACT_PATH;
	const mode = opts.mode ?? modeFromExtension(path);
	const hasExisting = opts.existingSchema !== undefined;

	if (mode === "typescript") {
		const missing = generateContractTypeScript({ ...opts, file: path });
		if (missing === "") return { code: "", path, overwrite: false };
		if (!hasExisting) {
			// No file to preserve: `missing` is the complete, self-contained
			// contract (see `generateContractTypeScript`'s own doc).
			return { code: missing, path, overwrite: false };
		}

		// An existing file with missing models: try a structural merge first —
		// it only ever succeeds when it can identify, with certainty, exactly
		// where every new declaration and relation belongs (real TS AST, exact
		// source-position splices, never a reprint of the user's file). Fall
		// back to the manual-paste throw when it can't.
		// The structural merger only knows the SQL builder's shape.
		const attempt =
			opts.provider === "mongodb"
				? { code: undefined, unsupportedReason: "MongoDB contracts are not merged automatically" }
				: await mergeTypeScriptContract({
						existingSource: opts.existingSchema!,
						generatorOptions: { ...opts, file: path },
					});
		if (attempt.code !== undefined) {
			// `code` is now the complete file — same reasoning as the PSL merge
			// path below: safe for the CLI's unconditional overwrite. The merger
			// edits no imports, so a new `.default(autoincrement())` gets its own.
			const needsImport =
				missing.includes("autoincrement()") &&
				// `[^{}]*`, not `[^}]*`: stopping at either brace keeps the scan linear (no ReDoS).
				!/import\s*\{[^{}]*\bautoincrement\b/.test(opts.existingSchema!);
			const code = needsImport
				? `import { autoincrement } from ${JSON.stringify(builderModuleFor(opts.provider))};\n${attempt.code}`
				: attempt.code;
			return { code, path, overwrite: true };
		}

		throw new BetterAuthError(
			[
				`[prisma8] ${path} is missing models or fields Better Auth needs, and this generator cannot safely auto-merge into the existing TypeScript contract: ${attempt.unsupportedReason}.`,
				"",
				`Paste the following into the defineContract(...) factory in ${path} by hand — new consts before its return statement, each into the models map it returns, and fields where the comments say — then re-run generate to confirm nothing is left:`,
				"",
				missing,
			].join("\n"),
		);
	}

	// A blank file has nothing to preserve, so it gets the header and all.
	const existing = opts.existingSchema?.trim() ? opts.existingSchema : undefined;
	if (existing === undefined) {
		return {
			code: generateContractPrisma({ ...opts, existingSchema: undefined }),
			path,
			overwrite: hasExisting,
		};
	}
	const code = mergePslContract({
		source: existing,
		path,
		models: resolveModels(opts),
		namespace: opts.namespace,
	});
	return { code, path, overwrite: code !== "" };
}
