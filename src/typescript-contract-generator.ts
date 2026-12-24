import type { DBFieldAttribute, DBTableIndex } from "@better-auth/core/db";
import { generateMongoContractTypeScript } from "./mongo-contract-typescript";
import {
	enumMembersFor,
	type GenerateContractOptions,
	ID_GENERATOR_CALLS,
	isUnboundedText,
} from "./schema-generator";
import { type FieldAdditions, planContractAdditions } from "./typescript-contract-merge";

/**
 * Emits a Prisma 8 **TypeScript** data contract (`contract.ts`), the sibling
 * of `generateContractPrisma` in `./schema-generator`.
 *
 * Prisma 8 has exactly two contract-authoring languages and the *file
 * extension* picks between them: `contract.prisma` is PSL, `contract.ts` is
 * the `defineContract()` builder from
 * `@prisma/orm-postgres/contract-builder`. Both lower to the same
 * `contract.json`, so this generator has to make the same decisions the PSL
 * generator makes — model names, column names, id shape, referential actions
 * — or the adapter's `db.orm.<Model>` lookups break at runtime.
 *
 * Everything below was written against the *installed* `8.0.1` type
 * definitions (`@prisma/orm-family-sql/dist/contract-builder-*.d.mts` and the
 * family/target packs), not against documentation.
 */

/** Where the Better Auth CLI writes a TypeScript contract by default. */
export const DEFAULT_TS_CONTRACT_PATH = "prisma/contract.ts";

/**
 * The module the builder helpers come from. Prisma ships one authoring
 * package per target; the helper *names* are shared (they come from the SQL
 * family pack) but the `type` constructors are target-derived, so the import has
 * to match the provider.
 *
 * Every façade is a dev dependency, and each generated contract is
 * type-checked and built against its own builder in the tests.
 */
export function builderModuleFor(provider: GenerateContractOptions["provider"]): string {
	return `@prisma/orm-${provider === "postgresql" ? "postgres" : provider}/contract-builder`;
}

/**
 * The capability lists a fresh contract requires; `defineContract` refuses a
 * contract without one. The oldest supported version of each database, so the
 * contract can be signed on every version Prisma supports; nothing this
 * generator emits, and nothing the adapter runs, needs a newer one.
 */
const CAPABILITY_LISTS: Record<Exclude<GenerateContractOptions["provider"], "mongodb">, [string, string]> = {
	postgresql: ["postgres15", "postgresDriver"],
	sqlite: ["sqlite3_38", "sqliteDriver"],
	mysql: ["mysql8_4", "mysqlDriver"],
	mariadb: ["mariadb10_11", "mariadbDriver"],
};

/**
 * Better Auth spells referential actions as lowercase, space-separated
 * strings (`"set null"`). PSL spells them PascalCase (`SetNull`). The
 * TypeScript builder spells them **camelCase** (`setNull`) — see
 * `ForeignKeyOptions` in the family pack's `contract-builder-*.d.mts`. Three
 * spellings for one concept; this map owns the third.
 */
const REFERENTIAL_ACTIONS: Record<string, string> = {
	"no action": "noAction",
	restrict: "restrict",
	cascade: "cascade",
	"set null": "setNull",
	"set default": "setDefault",
};

/**
 * Mirrors `toContractModelName` in `src/prisma8-adapter.ts` (and its copy in
 * `src/schema-generator.ts`) exactly. First-letter uppercase only — *not*
 * general PascalCase — because that is the transform the adapter applies
 * before indexing `db.orm.<schema>.<Model>`.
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
	table: { modelName?: string | undefined },
	usePlural: boolean,
): string {
	const base = table.modelName || modelKey;
	return usePlural ? `${base}s` : base;
}

/**
 * The physical column name, which doubles as the *contract field key*: the
 * adapter resolves fields through `getFieldName` (returning the physical
 * `fieldName`) and then indexes the ORM field proxy with it, so a contract
 * that declared fields under their logical names would not resolve.
 */
function columnNameFor(fieldKey: string, field: DBFieldAttribute): string {
	return field.fieldName || fieldKey;
}

/** A bare JS identifier can be used as an unquoted object key / dot access. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function quote(value: string): string {
	return JSON.stringify(value);
}

/** Object-literal key: bare when it is a valid identifier, quoted otherwise. */
function objectKey(name: string): string {
	return IDENTIFIER.test(name) ? name : quote(name);
}

/** `cols.userId` vs `cols["user-id"]` — Better Auth field names are free-form. */
function memberAccess(object: string, name: string): string {
	return IDENTIFIER.test(name)
		? `${object}.${name}`
		: `${object}[${quote(name)}]`;
}

export interface EmittedField {
	/** Contract field key === physical column name. */
	name: string;
	/** The full builder chain, e.g. `field.column(type.String()).optional()`. */
	expression: string;
	/** Trailing `// …` note, without the slashes. */
	note?: string | undefined;
}

/**
 * Kept as data, not text: the merge path has to know which column a relation
 * hangs on, and that column's key may differ in the user's own model.
 */
export interface EmittedRelation {
	name: string;
	kind: "belongsTo" | "hasOne" | "hasMany";
	/** The other model's contract name, also its `const` identifier. */
	target: string;
	/** The foreign key column: on this model for `belongsTo`, else on `target`. */
	column: string;
	/** `belongsTo` only: the column on `target` it references. */
	to?: string | undefined;
}

export interface EmittedForeignKey {
	/** Source column on this model. */
	column: string;
	/** The target model's contract name — also its `const` identifier. */
	targetName: string;
	targetField: string;
	/** Already mapped to the builder's camelCase spelling. */
	onDelete: string;
}

export interface EmittedIndex {
	columns: string[];
	unique: boolean;
	name?: string | undefined;
}

export interface ResolvedModel {
	key: string;
	tableName: string;
	/**
	 * The contract model name. Also the identifier of the single `const` this
	 * model is declared under (see `renderModelDeclaration`) — relations and
	 * foreign keys reference it directly, since `.relations({...})` returns a
	 * new builder rather than mutating in place and is only ever called from
	 * inside the `models` map (textually after every model's `const`, so every
	 * token — parent or child — is already in scope regardless of direction).
	 */
	contractName: string;
	fields: EmittedField[];
	relations: EmittedRelation[];
	foreignKeys: EmittedForeignKey[];
	indexes: EmittedIndex[];
	/** Compound `@@unique` equivalents — the `.attributes({ uniques })` stage. */
	uniques: EmittedIndex[];
	/** Text enums this model's literal-union fields use, declared before it. */
	enums: { name: string; members: [string, string][] }[];
	/** The non-default Postgres schema the model lives in, if any. */
	namespace?: string | undefined;
}

/**
 * The builder expression for a Better Auth field type.
 *
 * Prisma 8.0.0-rc.21 removed field presets (`field.text()`, …): every column
 * is `field.column(type.X())`, with the same names PSL uses, so a PSL and a
 * TypeScript contract generated from one schema emit the same contract.
 */
function baseExpressionFor(
	field: DBFieldAttribute,
	provider: GenerateContractOptions["provider"],
	indexed: boolean,
): { expression: string; note?: string | undefined; isList: boolean } {
	const type = field.type;
	// MySQL/MariaDB's `String` is a `varchar(191)`; see `isUnboundedText`.
	const text =
		provider === "mysql" || provider === "mariadb"
			? 'field.column(type.String({ storage: "text" }))'
			: "field.column(type.String())";

	// `Array<LiteralString>` — a string-literal union. A plain text column
	// here; `resolveModels` makes it a text enum where it can (see there).
	if (Array.isArray(type)) {
		return {
			expression: "field.column(type.String())",
			note: `one of: ${type.join(", ")}`,
			isList: false,
		};
	}

	switch (type) {
		case "string":
			return {
				expression: isUnboundedText(field, provider, indexed) ? text : "field.column(type.String())",
				isList: false,
			};
		case "number":
			return {
				expression: field.bigint ? "field.column(type.BigInt({ as: \"number\" }))" : "field.column(type.Int())",
				isList: false,
			};
		case "boolean":
			return { expression: "field.column(type.Boolean())", isList: false };
		case "date": {
			// `onUpdate` is documented as a database-level on-update trigger,
			// which is `now` on both create and update, PSL's
			// `DateTime @onCreate(now()) @onUpdate(now())`.
			if (field.onUpdate) {
				return {
					expression:
						"field.column(type.DateTime()).onCreate(gen.now()).onUpdate(gen.now())",
					isList: false,
				};
			}
			return { expression: "field.column(type.DateTime())", isList: false };
		}
		case "json":
			return provider === "postgresql"
				? { expression: "field.column(type.Jsonb())", isList: false }
				: { expression: "field.column(type.Json())", isList: false };
		case "string[]":
		case "number[]": {
			// `.many()` on the scalar field builder is the array modifier; like
			// PSL's `String[]` it is a Postgres-only feature.
			const element = type === "string[]" ? "field.column(type.String())" : "field.column(type.Int())";
			return provider === "postgresql"
				? { expression: `${element}.many()`, isList: true }
				: {
						expression: text,
						note: `${type} — ${provider} has no scalar lists; stored as a serialized TEXT value`,
						isList: false,
					};
		}
		default: {
			// Exhaustive over the documented `DBFieldType` union.
			const exhaustive: never = type;
			throw new Error(
				`Unsupported Better Auth field type: ${String(exhaustive)}`,
			);
		}
	}
}

/**
 * `.default(...)` for *literal* primitives only.
 *
 * Better Auth applies `defaultValue` at write time and explicitly does not
 * create a database default, but a literal is exactly what a column default
 * can express, and having it in the contract means a column added by a later
 * migration backfills instead of failing on existing rows. Thunks
 * (`() => new Date()`) are **never invoked** at generate time — their value is
 * per-write, not a column default.
 */
function defaultCallFor(field: DBFieldAttribute): string | undefined {
	const value = field.defaultValue;
	if (typeof value === "function") return undefined;
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return `.default(${value})`;
	if (typeof value === "number") return `.default(${value})`;
	if (typeof value === "string") return `.default(${quote(value)})`;
	// Dates / arrays / JSON documents have no portable literal spelling here.
	return undefined;
}

/** The id column's builder chain. */
function idExpressionFor(
	useNumberId: boolean,
	useUUID: boolean,
	idGenerator: GenerateContractOptions["idGenerator"],
): string {
	// `field.column(type.String()).id()` is the TS spelling of PSL's `String @id` with no
	// default: Better Auth generates ids in application code, so the column
	// must not carry a generator.
	//
	// `useNumberId` is PSL's `Int @id @default(autoincrement())`, with
	// `autoincrement` imported from the contract builder; both lower to the
	// same column default.
	if (useNumberId) return "field.column(type.Int()).id().default(autoincrement())";

	// `useUUID` is the id counterpart for `advanced.database.generateId:
	// "uuid"`. PSL's matching spelling is `@onCreate(uuid(7))` (see `schema-generator.ts`'s `resolveModels`), and
	// both lower to the *identical* internal representation
	// (`{ kind: "generator", id: "uuidv7" }`, verified by reading
	// `orm-target-postgres`'s `postgresDefaultFunctionRegistryEntries`
	// directly), so PSL- and TypeScript-authored contracts generate ids the
	// same way.
	//
	// Generation is *client-side* — the ORM runtime mints the UUID before the
	// insert, the same mechanism `gen.now()` uses — not a database default, so there is no PostgreSQL
	// version floor the way a raw `gen_random_uuid()` default would have.
	// v7 (not v4): time-ordered, which gives better B-tree locality than a
	// fully-random primary key on an insert-heavy table.
	//
	// `UuidString` is `character(36)` (`sql/char@1`), not `text`, kept from
	// the removed `field.id.uuidv7String()` preset so existing contracts do
	// not change —
	// unlike `useNumberId`'s `Int`, this needs no foreign key override below:
	// verified directly (a `character(36)` id with a plain `String`
	// foreign key creates, enforces the FK constraint, and looks up
	// correctly) that Postgres's "character" type family interoperates with
	// `text` for both FK constraints and equality, unlike `integer`/`text`.
	if (useUUID) return "field.column(type.UuidString()).id().onCreate(gen.uuid(7))";

	// A `text` id, like PSL's, for the reason `GenerateContractOptions.idGenerator` gives.
	if (idGenerator) {
		return `field.column(type.String()).id().onCreate(gen.${ID_GENERATOR_CALLS[idGenerator]})`;
	}

	return "field.column(type.String()).id()";
}

/** Resolves every table into the pieces the renderer emits. */
export function resolveModels(opts: GenerateContractOptions): ResolvedModel[] {
	const { tables, provider } = opts;
	const usePlural = opts.usePlural ?? false;
	const useNumberId = opts.useNumberId ?? false;
	const useUUID = !useNumberId && (opts.useUUID ?? false);
	const idGenerator = useNumberId || useUUID ? undefined : opts.idGenerator;
	const namespace = opts.namespace === "public" ? undefined : opts.namespace;
	// shortcut: a TS enum also needs an `enums` entry in the factory's return,
	// which the merge path cannot splice, so merged/pasted models keep `String`;
	// upgrade when typescript-contract-merge.ts learns to merge `enums`.
	const useEnums = provider === "postgresql" && opts.existingSchema === undefined;

	const keys = Object.keys(tables);
	// Deterministic model order: Better Auth's own `order` first (user=1,
	// session=2, account=3, verification=4), then declaration order for the
	// remaining plugin tables. Byte-identical output across runs.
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
		// A table that opted out of migrations owns its own DDL.
		if (table.disableMigrations) continue;
		const tableName = tableNameFor(key, table, usePlural);
		models.set(key, {
			key,
			tableName,
			contractName: toContractModelName(tableName),
			fields: [
				{
					name: "id",
					expression: idExpressionFor(useNumberId, useUUID, idGenerator),
					note:
						useNumberId || useUUID || idGenerator
							? undefined
							: "id is generated by Better Auth, not the database",
				},
			],
			relations: [],
			foreignKeys: [],
			indexes: [],
			uniques: [],
			enums: [],
			namespace,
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

		for (const [fieldKey, attribute] of Object.entries(table.fields)) {
			const column = columnNameFor(fieldKey, attribute);
			const base = baseExpressionFor(attribute, provider, inCompositeIndex.has(fieldKey));
			let expression = base.expression;
			if (useEnums && Array.isArray(attribute.type)) {
				// Same text enum as PSL's `enum X { @@type("pg/text@1") … }`.
				const name = `${model.contractName}${column[0]!.toUpperCase()}${column.slice(1)}`;
				model.enums.push({ name, members: enumMembersFor(attribute.type) });
				expression = `field.namedType(${name})`;
				base.note = undefined;
			}

			// The FK side of a relation. Better Auth types *every* foreign key
			// as `string` because it never sees the column type; under
			// `useNumberId` the referenced id is an integer and Prisma rejects a
			// mismatched relation, so the id type wins.
			const references = attribute.references;
			const target = references ? models.get(references.model) : undefined;
			if (references && target && references.field === "id" && useNumberId) {
				expression = "field.column(type.Int())";
			}

			// `required` defaults to true; only an explicit `false` is optional.
			// A scalar list is never nullable (matching PSL's rejection of
			// `String[]?`).
			const optional = attribute.required === false && !base.isList;
			if (optional) expression += ".optional()";
			if (attribute.unique) expression += ".unique()";
			const defaultCall = defaultCallFor(attribute);
			if (defaultCall) expression += defaultCall;
			// The contract field key is already the physical column name, so
			// `.column()` is only emitted when the logical and physical names
			// differ — it pins the mapping the same way PSL's `@map` does, and
			// keeps the rename visible in the contract.
			if (column !== fieldKey) expression += `.column(${quote(column)})`;

			const notes: string[] = [];
			if (base.note) notes.push(base.note);
			if (typeof attribute.defaultValue === "function") {
				notes.push("default is computed by Better Auth on write");
			}
			if (attribute.sortable) notes.push("sortable");

			if (references && !target) {
				// Referenced table disabled or absent — record it rather than
				// emitting a dangling foreign key.
				notes.push(
					`references ${references.model}.${references.field} (model not emitted)`,
				);
			} else if (references && target) {
				const onDelete =
					REFERENTIAL_ACTIONS[references.onDelete ?? "cascade"] ?? "cascade";
				const targetColumn = columnResolverFor(references.model)(
					references.field,
				);

				model.foreignKeys.push({
					column,
					targetName: target.contractName,
					targetField: targetColumn,
					onDelete,
				});

				// `userId` -> `user`; anything else falls back to the target
				// model name so the relation is still readable.
				const stem = column.endsWith("Id")
					? column.slice(0, -2)
					: lowerFirst(target.contractName);
				const taken = new Set(model.relations.map((r) => r.name));
				let relationName =
					stem.length > 0 ? stem : lowerFirst(target.contractName);
				if (taken.has(relationName) || relationName === column) {
					relationName = `${relationName}Ref`;
				}

				model.relations.push({
					name: relationName,
					kind: "belongsTo",
					target: target.contractName,
					column,
					to: targetColumn,
				});

				// A unique FK is a one-to-one, PSL's singular `Model?` back-reference.
				const oneToOne = attribute.unique === true;
				target.relations.push({
					name: backRelationName(target, model.tableName, column, oneToOne),
					kind: oneToOne ? "hasOne" : "hasMany",
					target: model.contractName,
					column,
				});
			}

			model.fields.push({
				name: column,
				expression,
				note: notes.length > 0 ? notes.join("; ") : undefined,
			});

			if (attribute.index) {
				fieldIndexes.push({ columns: [column], unique: false });
			}
		}

		const resolveColumn = columnResolverFor(key);
		for (const index of table.indexes ?? []) {
			const resolved: EmittedIndex = {
				columns: index.fields.map(resolveColumn),
				unique: index.unique === true,
				name: index.name,
			};
			// A compound unique is the `@@unique` equivalent, which the builder
			// models as a model *attribute* rather than an index; everything else
			// is an index in the SQL stage.
			if (resolved.unique) model.uniques.push(resolved);
			else model.indexes.push(resolved);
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
 * Names the `hasMany` back-relation on the referenced model. Two models can be
 * joined more than once (an audit table with `actorId` and `subjectId` both
 * pointing at `user`), so a collision falls back to including the FK column.
 * A one-to-one (`hasOne`) back-relation is singular.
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
		...target.relations.map((r) => r.name),
	]);
	if (!taken.has(plural)) return plural;
	return `${plural}_${fkColumn}`;
}

const INDENT = "  ";

/** One `key: expression, // note` line of a model's `fields`. */
export function renderField(field: EmittedField): string {
	return `${objectKey(field.name)}: ${field.expression},${field.note ? ` // ${field.note}` : ""}`;
}

function indent(lines: string[], level: number): string[] {
	return lines.map((line) =>
		line.length === 0 ? line : INDENT.repeat(level) + line,
	);
}

/** Renders `constraints.index([...], { … })` / `constraints.unique(...)`. */
export function renderIndexCall(
	index: EmittedIndex,
	dsl: "index" | "unique",
	refObject: string,
): string {
	const columns = index.columns
		.map((column) => memberAccess(refObject, column))
		.join(", ");
	const options: string[] = [];
	if (index.name) {
		// `map` is documented as "exact physical name — adopted verbatim, no
		// wire hash", which is what `DBTableIndex.name` means ("portable
		// database index name"). `constraints.unique` has no `map`, only a
		// `name` that the builder hashes into a wire name, so a named compound
		// unique gets the closest available spelling.
		options.push(
			dsl === "index"
				? `map: ${quote(index.name)}`
				: `name: ${quote(index.name)}`,
		);
	}
	const optionsArgument =
		options.length > 0 ? `, { ${options.join(", ")} }` : "";
	return `constraints.${dsl}([${columns}]${optionsArgument})`;
}

/** Renders `constraints.foreignKey(…)`; `target` is the referenced field's ref. */
export function renderForeignKeyCall(fk: EmittedForeignKey, target: string): string {
	return [
		`constraints.foreignKey(`,
		`${INDENT}${memberAccess("cols", fk.column)},`,
		`${INDENT}${target},`,
		`${INDENT}{ onDelete: ${quote(fk.onDelete)} },`,
		`)`,
	].join("\n");
}

/** `User.refs.id`, the typed reference to a field of the model bound to `token`. */
export function fieldRef(token: string, field: string): string {
	return memberAccess(`${token}.refs`, field);
}

/**
 * Renders the single `const` a model is declared under:
 *
 * ```ts
 * const User = model("User", { fields: { … } }).sql({ table: "user" });
 * ```
 *
 * Relations are deliberately **not** chained here. `.relations({...})` on
 * `ContractModelBuilder` returns a *new* builder rather than mutating in
 * place, and a `.sql(...)` foreign-key constraint only ever needs the
 * *other* model's bare token (via `Model.refs.<field>`), never its
 * relations — so a parent's `hasMany` pointing at a child and the child's
 * `belongsTo` pointing back at the parent never actually forms a cycle at
 * the `const`-declaration level. `.relations({...})` is called later, once
 * per model, inside the `return { models: {...} } }` object literal that
 * `generateContractTypeScript` builds — textually after every model's
 * `const`, so every token (parent or child) is already in scope by the time
 * any `.relations()` call runs. See `renderMapEntry`.
 */
export function renderModelDeclaration(model: ResolvedModel, base: number): string {
	// A model with a foreign key referencing *itself* (a hierarchical plugin
	// table — `parentId` pointing back at its own `id`, common for nested
	// categories, org trees, threaded comments) cannot chain `.sql(...)`
	// straight onto its own `const`: the callback's own text would read
	// `<Name>.refs.<field>` before `const <Name> = ...` has finished
	// evaluating. At runtime this is actually fine — `.sql()`'s callback runs
	// lazily, well after the factory body returns — but TypeScript's static
	// checker still flags it (`TS7022`, "implicitly has type 'any' because it
	// ... is referenced directly or indirectly in its own initializer"). A
	// *forward* reference to a **different**, later-declared model is not affected —
	// only a model referencing itself is — so this split only applies then.
	//
	// Fix: declare the bare `model(...)` (optionally with `.attributes(...)`,
	// which never touches other models' tokens) under a `<Name>Base`
	// identifier first, then `.sql(...)` on a *second* statement — assigned
	// to the name every other model, relation, and the `models` map actually
	// uses — with self-targeting foreign keys reading `<Name>Base.refs...`
	// instead. `.refs` is available immediately once `model(...)` is called
	// (set in the builder's constructor), independent of any later chaining,
	// so this is not itself circular.
	const selfFk = model.foreignKeys.some((fk) => fk.targetName === model.contractName);
	const baseName = selfFk ? `${model.contractName}Base` : model.contractName;
	const refsFor = (targetName: string) =>
		targetName === model.contractName ? baseName : targetName;

	const lines: string[] = [];
	for (const e of model.enums) {
		const members = e.members.map(([name, value]) => `member(${quote(name)}, ${quote(value)})`);
		lines.push(`const ${e.name} = enumType(${quote(e.name)}, { codecId: "pg/text@1" }, ${members.join(", ")});`, "");
	}
	lines.push(`const ${baseName} = model(${quote(model.contractName)}, {`);
	if (model.namespace) lines.push(`${INDENT}namespace: ${quote(model.namespace)},`);
	lines.push(`${INDENT}fields: {`);
	for (const field of model.fields) lines.push(`${INDENT}${INDENT}${renderField(field)}`);
	lines.push(`${INDENT}},`);
	lines.push(`})`);

	if (model.uniques.length > 0) {
		// The `@@unique` equivalent. The builder models a compound unique as a
		// model *attribute*, not as an index in the SQL stage.
		lines.push(`${INDENT}.attributes(({ fields, constraints }) => ({`);
		lines.push(`${INDENT}${INDENT}uniques: [`);
		for (const unique of model.uniques) {
			lines.push(
				`${INDENT}${INDENT}${INDENT}${renderIndexCall(unique, "unique", "fields")},`,
			);
		}
		lines.push(`${INDENT}${INDENT}],`);
		lines.push(`${INDENT}}))`);
	}

	const needsSqlContext =
		model.indexes.length > 0 || model.foreignKeys.length > 0;
	if (!needsSqlContext) {
		// `table` pins the physical table name Better Auth addresses — the
		// contract model name is its capitalized form, so without this the
		// builder would create a `User` table for a `user` model.
		lines.push(`${INDENT}.sql({ table: ${quote(model.tableName)} });`);
		return indent(lines, base).join("\n");
	}

	if (selfFk) {
		lines[lines.length - 1] += ";";
		lines.push("");
		lines.push(`const ${model.contractName} = ${baseName}`);
	}

	lines.push(`${INDENT}.sql(({ cols, constraints }) => ({`);
	lines.push(`${INDENT}${INDENT}table: ${quote(model.tableName)},`);
	if (model.indexes.length > 0) {
		lines.push(`${INDENT}${INDENT}indexes: [`);
		for (const index of model.indexes) {
			lines.push(
				`${INDENT}${INDENT}${INDENT}${renderIndexCall(index, "index", "cols")},`,
			);
		}
		lines.push(`${INDENT}${INDENT}],`);
	}
	if (model.foreignKeys.length > 0) {
		lines.push(`${INDENT}${INDENT}foreignKeys: [`);
		for (const fk of model.foreignKeys) {
			const call = renderForeignKeyCall(fk, fieldRef(refsFor(fk.targetName), fk.targetField));
			lines.push(...indent(`${call},`.split("\n"), 3));
		}
		lines.push(`${INDENT}${INDENT}],`);
	}
	lines.push(`${INDENT}}));`);

	return indent(lines, base).join("\n");
}

/**
 * The *typed* overload, taking the target's model token rather than its name
 * as a string. Prisma emits a PN_CONTRACT_TYPED_FALLBACK_AVAILABLE runtime
 * warning for the string form, and the token form type-checks the fields
 * against the target's real ones.
 */
function relationExpression(relation: EmittedRelation): string {
	const options =
		relation.kind === "belongsTo"
			? `from: ${quote(relation.column)}, to: ${quote(relation.to ?? "id")}`
			: `by: ${quote(relation.column)}`;
	return `rel.${relation.kind}(${relation.target}, { ${options} })`;
}

/** One `key: expression,` line inside a `.relations({...})` call. */
export function renderRelationProperty(relation: EmittedRelation, base: number): string {
	return indent(
		[`${objectKey(relation.name)}: ${relationExpression(relation)},`],
		base,
	).join("\n");
}

/**
 * Renders one model's entry in the `models` map handed back from the
 * `defineContract` factory: a bare identifier when the model has no
 * relations, `Name: Name.relations({...})` otherwise.
 */
export function renderMapEntry(model: ResolvedModel, base: number): string {
	if (model.relations.length === 0) {
		return indent([`${model.contractName},`], base).join("\n");
	}
	const lines = [`${model.contractName}: ${model.contractName}.relations({`];
	for (const relation of model.relations) {
		lines.push(renderRelationProperty(relation, 1));
	}
	lines.push(`}),`);
	return indent(lines, base).join("\n");
}

const HEADER = [
	"// Generated by better-auth-adapter-prisma8 via `npx auth generate`.",
	"//",
	"// This is a Prisma Next (Prisma 8) data contract authored with the",
	"// TypeScript builder. It declares no `datasource` or `generator`: the",
	"// provider and connection live in `prisma.config.ts`, and the artifacts",
	"// come from `npx prisma contract emit`.",
	"//",
	"// Model names are the capitalized form of Better Auth's physical table",
	"// names, because that is how the adapter addresses them (`db.orm.User`);",
	"// `.sql({ table })` pins the physical table name Better Auth expects, and",
	"// each field key is the physical column name the adapter queries by.",
].join("\n");

/**
 * The import statement.
 *
 * `defineContract`, plus what the factory does not hand over: the capability
 * lists, `autoincrement` and `enumType`/`member`. The models are declared
 * inside the `defineContract(scaffold, factory)` factory, which hands them
 * `field`, `model`, `type`, `gen` and `rel` already composed with the target pack.
 */
function renderImport(
	provider: keyof typeof CAPABILITY_LISTS,
	models: ResolvedModel[],
): string {
	const names = ["defineContract"];
	if (usesAutoincrement(models)) names.unshift("autoincrement");
	if (models.some((m) => m.enums.length > 0)) names.push("enumType", "member");
	names.push(...CAPABILITY_LISTS[provider]);
	return `import { ${names.join(", ")} } from ${quote(builderModuleFor(provider))};`;
}

/** True when any field of these models defaults to `autoincrement()`. */
export function usesAutoincrement(models: ResolvedModel[]): boolean {
	return models.some((m) => m.fields.some((f) => f.expression.includes("autoincrement()")));
}

/** True when any field of these models calls a `gen.*` generator. */
export function usesGenerators(models: ResolvedModel[]): boolean {
	return models.some((m) => m.fields.some((f) => f.expression.includes("gen.")));
}

/** The factory's destructured helper list, narrowed to what the body uses. */
function renderHelpers(models: ResolvedModel[]): string {
	const names = ["field", "model", "type"];
	if (usesGenerators(models)) names.push("gen");
	if (models.some((m) => m.relations.length > 0)) names.push("rel");
	return `({ ${names.join(", ")} })`;
}

/**
 * Renders the TypeScript contract source.
 *
 * With no `existingSchema` this is a complete, self-contained `contract.ts`
 * (header + import + one `const` per model + `export const contract = …`).
 * With an `existingSchema` it renders *only* what that file is missing —
 * whole models, and fields of the models it already declares — as a
 * paste-ready snippet, and returns `""` when nothing is missing, matching
 * `generateContractPrisma`'s idempotency contract. The snippet is what the
 * user pastes when `mergeTypeScriptContract` declines the file.
 *
 * The export is a **named** `contract`, matching what `create-prisma`
 * scaffolds and what `@prisma/orm-family-sql`'s TypeScript-contract loader
 * (`typescriptContractFromPath`) checks first: `mod.default ?? mod.contract`.
 * A default
 * export is also accepted by that loader, but the named form is what a
 * project's own `contract.ts` will already look like, so merged output stays
 * visually consistent with it.
 */
export function generateContractTypeScript(
	opts: GenerateContractOptions,
): string {
	if (opts.provider === "mongodb") return generateMongoContractTypeScript(opts);
	const models = resolveModels(opts);

	if (opts.existingSchema === undefined) {
		const parts: string[] = [HEADER, ""];
		parts.push(renderImport(opts.provider, models), "");
		// The scaffold argument. The two-argument overload is the only one that
		// hands the factory the pack-composed helpers. A model's `namespace`
		// must be one the scaffold declares.
		const namespace = models[0]?.namespace;
		const capabilities = CAPABILITY_LISTS[opts.provider].map((list) => `...${list}`).join(", ");
		const scaffold = `{ requiredCapabilities: [${capabilities}]${
			namespace ? `, namespaces: [${quote(namespace)}]` : ""
		} }`;
		parts.push(`export const contract = defineContract(${scaffold}, ${renderHelpers(models)} => {`);
		for (const model of models) {
			parts.push(renderModelDeclaration(model, 1), "");
		}
		const enumNames = models.flatMap((m) => m.enums.map((e) => e.name));
		if (models.length === 0) {
			parts.push(`${INDENT}return { models: {} };`);
		} else {
			parts.push(`${INDENT}return {`);
			if (enumNames.length > 0) {
				parts.push(`${INDENT}${INDENT}enums: { ${enumNames.join(", ")} },`);
			}
			parts.push(`${INDENT}${INDENT}models: {`);
			for (const model of models) {
				parts.push(renderMapEntry(model, 3));
			}
			parts.push(`${INDENT}${INDENT}},`);
			parts.push(`${INDENT}};`);
		}
		parts.push("});");
		return `${parts.join("\n")}\n`;
	}

	const { missingModels, additions, problems } = planContractAdditions(opts.existingSchema, models);
	if (missingModels.length === 0 && additions.length === 0) return "";

	const preamble = ["// Added by better-auth-adapter-prisma8 via `npx auth generate`."];
	if (missingModels.length > 0) {
		preamble.push(
			"//",
			"// Paste these declarations inside the `defineContract(…, ({ field, model,",
			"// type, gen, rel }) => { … })` factory of your existing contract, before the",
			"// `return` statement, then add each new model to the `models` map it",
			"// returns:",
		);
		for (const model of missingModels) preamble.push(...commented(renderMapEntry(model, 0)));
		if (usesAutoincrement(missingModels)) {
			preamble.push(
				`//   and import \`autoincrement\` from ${quote(builderModuleFor(opts.provider))}.`,
			);
		}
	}
	for (const addition of additions) preamble.push(...renderFieldAdditions(addition));

	const relations = additions.flatMap(({ contractName, relations }) =>
		relations.map(
			(relation) =>
				`//   Add this to ${contractName}'s entry in the \`models\` map: ` +
				`${contractName}: ${contractName}.relations({ ${renderRelationProperty(relation, 0).slice(0, -1)} }), ` +
				`— or if it already has \`.relations(...)\`, add the \`${relation.name}\` property to it.`,
		),
	);
	if (relations.length > 0) {
		preamble.push(
			"//",
			"// Add these relations by hand — they belong on models this file",
			"// already declares:",
			...relations,
		);
	}
	if (problems.length > 0) {
		preamble.push(
			"//",
			"// Some of this may already be there, in a form this generator cannot read:",
			...problems.map((problem) => `//   ${problem}`),
		);
	}

	const parts = [preamble.join("\n")];
	for (const model of missingModels) parts.push(renderModelDeclaration(model, 0));
	return `${parts.join("\n\n")}\n`;
}

function commented(block: string): string[] {
	return block.split("\n").map((line) => `//   ${line}`);
}

/** The paste-in instructions for one existing model's missing fields. */
function renderFieldAdditions(addition: FieldAdditions): string[] {
	const { contractName, fields, uniques, indexes, foreignKeys } = addition;
	const lines: string[] = [];
	const section = (where: string, items: string[]) => {
		if (items.length === 0) return;
		lines.push("//", `// Add to ${where}:`);
		for (const item of items) lines.push(...commented(item));
	};
	section(`the \`fields\` of your existing \`${contractName}\` model`, fields.map(renderField));
	section(
		`\`${contractName}\`'s \`uniques\`, in \`.attributes(({ fields, constraints }) => ({ uniques: [ … ] }))\``,
		uniques.map((unique) => `${renderIndexCall(unique, "unique", "fields")},`),
	);
	section(
		`\`${contractName}\`'s \`indexes\`, in \`.sql(({ cols, constraints }) => ({ indexes: [ … ] }))\``,
		indexes.map((index) => `${renderIndexCall(index, "index", "cols")},`),
	);
	section(
		`\`${contractName}\`'s \`foreignKeys\`, in \`.sql(({ cols, constraints }) => ({ foreignKeys: [ … ] }))\``,
		foreignKeys.map(({ fk, ref }) => `${renderForeignKeyCall(fk, ref)},`),
	);
	return lines;
}
