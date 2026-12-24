import type { BetterAuthOptions } from "@better-auth/core";
import type { DBFieldAttribute } from "@better-auth/core/db";
import { getAuthTables } from "@better-auth/core/db";
import * as coreInternal from "@better-auth/core/db/internal";
import { createLogger } from "@better-auth/core/env";
import type { Prisma8AdapterConfig } from "./prisma8-adapter";

/**
 * Compares the client's Prisma contract with what the Better Auth
 * configuration needs, so drift is reported once, in full, by `auth check` and
 * before the first request, instead of as an ORM error in the middle of a
 * sign-in.
 *
 * A false positive would block every request of a working app, so a finding is
 * only made for something that cannot work. Whatever this file does not
 * recognise (a codec, a contract shape) passes.
 */

// Better Auth 1.7.2 has the `db/internal` module but not the schema checks,
// which came in 1.7.3. Reading them off a plain object rather than importing
// them by name keeps 1.7.2 loading, and bundlers from rejecting the import.
const core: Partial<typeof coreInternal> = coreInternal;

type Provider = Prisma8AdapterConfig["provider"];

/** The slice of a contract field this check reads. */
interface ContractField {
	nullable?: boolean;
	many?: unknown;
	type?: { kind?: string; codecId?: string };
}

interface ContractModel {
	fields?: Record<string, ContractField>;
	/** Set on a variant of a polymorphic model, whose shared fields are on its base. */
	base?: { namespace?: string; model?: string };
	discriminator?: { field?: string };
	storage?: {
		table?: string;
		collection?: string;
		namespaceId?: string;
		/** `column` on SQL targets, `field` on MongoDB. */
		fields?: Record<string, { column?: string; field?: string }>;
	};
}

interface ContractTable {
	columns?: Record<string, { default?: unknown }>;
	primaryKey?: { columns?: readonly string[] };
}

/** The slice of `db.contract` this check reads. */
interface ContractShape {
	roots?: Record<string, { namespace: string; model: string }>;
	domain?: { namespaces?: Record<string, { models?: Record<string, ContractModel> }> };
	storage?: {
		namespaces?: Record<string, { entries?: { table?: Record<string, ContractTable> } }>;
	};
	execution?: {
		mutations?: {
			defaults?: readonly { ref?: { namespace?: string; entry?: string; field?: string } }[];
		};
	};
}

/**
 * One problem. The first three kinds are Better Auth's own, so code that reads
 * `SchemaMismatchError.findings` recognises them; `table` and `column` are the
 * contract's model (the collection on MongoDB) and field names.
 */
export type ContractFinding =
	| { kind: "missing-table"; table: string; message: string }
	| {
			kind:
				| "missing-column"
				| "unexpected-required-column"
				| "optional-column-required"
				| "wrong-column-type";
			table: string;
			column: string;
			message: string;
	  };

export interface CompareContractInput {
	/** `db.contract`, as emitted by `prisma contract emit`. */
	contract: unknown;
	provider: Provider;
	/** Mirrors `Prisma8AdapterConfig.schema`; PostgreSQL only. @default "public" */
	schema?: string | undefined;
	usePlural?: boolean | undefined;
	idGenerator?: Prisma8AdapterConfig["idGenerator"];
	options: BetterAuthOptions;
}

type CodecFamily = "text" | "integer" | "decimal" | "boolean" | "date" | "uuid" | "objectId";

/**
 * What each codec holds. `decimal` is the numeric codecs that also accept
 * numeric text. Codecs whose value depends on the app (enum, json, bytes, the
 * `*-string` dates) are left out, which makes them pass.
 */
const CODECS: Record<CodecFamily, readonly string[]> = {
	text: [
		"pg/text@1",
		"pg/char@1",
		"pg/varchar@1",
		"sql/text@1",
		"sql/char@1",
		"sql/varchar@1",
		"sqlite/text@1",
		"mysql/text@1",
		"mongo/string@1",
	],
	integer: [
		"pg/int@1",
		"pg/int2@1",
		"pg/int4@1",
		"pg/int8@1",
		"pg/int8number@1",
		"sql/int@1",
		"sqlite/integer@1",
		"sqlite/bigint@1",
		"sqlite/bigintnumber@1",
		"mysql/int@1",
		"mysql/bigint@1",
		"mysql/bigintnumber@1",
		"mysql/double@1",
		"mongo/int32@1",
		"mongo/int64@1",
		"mongo/int64Number@1",
		"mongo/double@1",
	],
	decimal: [
		"pg/float@1",
		"pg/float4@1",
		"pg/float8@1",
		"pg/numeric@1",
		"pg/numeric-bignumber@1",
		"sql/float@1",
		"sqlite/real@1",
		"sqlite/decimal@1",
		"mysql/decimal@1",
		"mysql/decimal-bignumber@1",
		"mongo/decimal128@1",
		"mongo/decimal128-bignumber@1",
	],
	boolean: ["pg/bool@1", "sqlite/boolean@1", "mysql/boolean@1", "mongo/bool@1"],
	date: [
		"pg/timestamptz-date@1",
		"pg/timestamp-date@1",
		"pg/timestamptz-temporal@1",
		"pg/timestamp-temporal@1",
		"pg/timestamp-instant@1",
		"sqlite/datetime@1",
		"sqlite/datetime-temporal@1",
		"mysql/datetime@1",
		"mysql/datetime-temporal@1",
		"mysql/timestamp-date@1",
		"mysql/timestamp-temporal@1",
		"mongo/date@1",
	],
	uuid: ["pg/uuid@1"],
	objectId: ["mongo/objectId@1"],
};

const FAMILY_OF = new Map(
	Object.entries(CODECS).flatMap(([family, ids]) =>
		ids.map((id) => [id, family as CodecFamily] as const),
	),
);

/** The codec families that cannot hold a (non-list) Better Auth value of `type`. */
function conflictingFamilies(
	type: DBFieldAttribute["type"],
	provider: Provider,
	userDefined: boolean,
): readonly CodecFamily[] {
	// The Postgres codecs pass any value on and the server reads its text, so
	// `"12"` does fit an `int4` there, `"true"` a `bool` and `1` a `bool`.
	const parsesText = provider === "postgresql";
	// PostgreSQL and MySQL store a boolean or a date in a text column, but it
	// reads back as text: `"false"` counts as verified and an expiry never
	// passes. An app may handle that in its own fields, Better Auth does not.
	const keepsText =
		userDefined && provider !== "sqlite" && provider !== "mongodb" ? [] : (["text"] as const);
	if (Array.isArray(type)) return conflictingFamilies("string", provider, userDefined);
	switch (type) {
		case "string":
			return parsesText ? ["date"] : ["date", "boolean", "integer"];
		case "number":
			return [
				"date",
				...(parsesText ? [] : (["boolean"] as const)),
				...(provider === "mongodb" ? (["text"] as const) : []),
			];
		case "boolean":
			return ["integer", "decimal", "date", ...keepsText];
		case "date":
			return ["integer", "decimal", "boolean", ...keepsText];
		case "json":
			return ["date"];
		default:
			return [];
	}
}

const describeType = (type: DBFieldAttribute["type"]): string =>
	Array.isArray(type) ? "string" : type;

/** Whether `field` cannot store what Better Auth writes to it. */
function hasWrongType(
	attribute: DBFieldAttribute,
	field: ContractField,
	provider: Provider,
	userDefined: boolean,
): boolean {
	// A transform can store the value as any type.
	if (attribute.transform?.input || attribute.transform?.output) return false;
	const kind = field.type?.kind;
	if (kind !== undefined && kind !== "scalar") return false;
	const family = FAMILY_OF.get(field.type?.codecId ?? "");
	const { type } = attribute;

	if (type === "string[]" || type === "number[]") {
		if (field.many || !family) return false;
		// Without scalar lists Better Auth writes the list as JSON text.
		const text = provider !== "postgresql" && provider !== "mongodb";
		return text ? family !== "text" && family !== "decimal" : true;
	}
	// A `json` value may itself be a list.
	if (field.many) return type !== "json";
	return family !== undefined && conflictingFamilies(type, provider, userDefined).includes(family);
}

/** Whether every id Better Auth generates is one the id field refuses. */
function refusesGeneratedIds(
	field: ContractField,
	{ provider, idGenerator, options }: CompareContractInput,
): boolean {
	const generateId = options.advanced?.database?.generateId;
	// The MongoDB lane has no `idGenerator`: Better Auth writes every id there.
	const mintedByOrm = idGenerator !== undefined && provider !== "mongodb";
	// A hook can replace the generated id, and with these settings Better Auth
	// writes no id or one only the app knows the shape of.
	if (options.databaseHooks || mintedByOrm) return false;
	if (generateId !== undefined && generateId !== "uuid") return false;
	// The database mints uuids on PostgreSQL.
	if (generateId === "uuid" && provider === "postgresql") return false;
	const family = FAMILY_OF.get(field.type?.codecId ?? "");
	if (family === undefined || family === "text") return false;
	// Default ids are ObjectId hex strings on MongoDB, random text elsewhere.
	return !(family === "objectId" && generateId === undefined);
}

/** Finds a contract model the way the adapter does at runtime. */
function modelFinder(contract: ContractShape, provider: Provider, schema: string | undefined) {
	const namespaces = contract.domain?.namespaces;
	if (!namespaces) return undefined;
	const modelIn = (namespace: string | undefined, model: string | undefined) =>
		namespaces[namespace ?? ""]?.models?.[model ?? ""];

	/** The model with the fields it inherits from its base. */
	const resolve = (namespace: string, name: string) => {
		const model = modelIn(namespace, name);
		if (!model) return undefined;
		const base = model.base && modelIn(model.base.namespace ?? namespace, model.base.model);
		return {
			fields: { ...base?.fields, ...model.fields },
			discriminator: (base ?? model).discriminator?.field,
			/** The declaring model of a field, whose table holds its column. */
			owner: (field: string) => ({
				model: base && !model.fields?.[field] ? base : model,
				namespace: base && !model.fields?.[field] ? (model.base?.namespace ?? namespace) : namespace,
			}),
		};
	};

	if (provider === "mongodb") {
		const { roots } = contract;
		if (!roots) return undefined;
		return (name: string) => {
			const root = Object.hasOwn(roots, name) ? roots[name]! : undefined;
			return { label: name, model: root && resolve(root.namespace, root.model) };
		};
	}

	// The flat targets have one namespace: `unbound`, `__unbound__` before 8.0.1.
	const namespace =
		provider === "postgresql"
			? (schema ?? "public")
			: ["unbound", "__unbound__"].find((name) => namespaces[name]);
	if (namespace === undefined) return undefined;
	return (name: string) => {
		const contractName = name.charAt(0).toUpperCase() + name.slice(1);
		return {
			label: namespace === "public" || provider !== "postgresql" ? contractName : `${namespace}.${contractName}`,
			model: resolve(namespace, contractName),
		};
	};
}

type ResolvedModel = NonNullable<
	ReturnType<NonNullable<ReturnType<typeof modelFinder>>>["model"]
>;

/** Whether an insert may leave `name` out: it is nullable, or something fills it. */
function mayBeOmitted(contract: ContractShape, resolved: ResolvedModel, name: string): boolean {
	const field = resolved.fields[name];
	// The SQL contract cannot make a list optional, so a required one says nothing.
	if (!field || field.nullable !== false || field.many) return true;

	const { model, namespace } = resolved.owner(name);
	const entry = model.storage?.table ?? model.storage?.collection;
	const stored = model.storage?.fields?.[name];
	const column = stored?.column ?? stored?.field;
	if (entry === undefined || column === undefined) return true;
	const storageNamespace = model.storage?.namespaceId ?? namespace;

	const generated = contract.execution?.mutations?.defaults?.some(
		({ ref }) =>
			ref?.entry === entry &&
			ref.field === column &&
			(ref.namespace === undefined || ref.namespace === storageNamespace),
	);
	if (generated) return true;
	// MongoDB has no stored defaults.
	if (model.storage?.table === undefined) return false;

	const table = contract.storage?.namespaces?.[storageNamespace]?.entries?.table?.[entry];
	const definition = table?.columns?.[column];
	if (!definition || definition.default !== undefined) return true;
	// SQLite fills an omitted `INTEGER PRIMARY KEY` itself.
	const key = table.primaryKey?.columns;
	return field.type?.codecId === "sqlite/integer@1" && key?.length === 1 && key[0] === column;
}

/** The keys of the fields the app itself added to a core model. */
function additionalFieldsOf(options: BetterAuthOptions, table: string): ReadonlySet<string> {
	const model = (options as Record<string, { additionalFields?: object } | undefined>)[table];
	return new Set(Object.keys(model?.additionalFields ?? {}));
}

/** Every way `contract` cannot hold what `options` makes Better Auth write. */
export function compareContract(input: CompareContractInput): ContractFinding[] {
	const { provider, usePlural, idGenerator, options } = input;
	const contract = input.contract as ContractShape | null | undefined;
	const find = contract ? modelFinder(contract, provider, input.schema) : undefined;
	if (!contract || !find) return [];

	const findings: ContractFinding[] = [];
	// Two Better Auth models can share one table, so what is written to it is
	// only known once every model has been read.
	const checked = new Map<string, { resolved: ResolvedModel | undefined; written: Set<string> }>();

	for (const [key, table] of Object.entries(getAuthTables(options))) {
		// Such a table manages its own storage.
		if (table.disableMigrations) continue;
		const modelName = usePlural ? `${table.modelName}s` : table.modelName;
		const { label, model } = find(modelName);
		let entry = checked.get(label);
		if (!entry) {
			entry = { resolved: model, written: new Set() };
			checked.set(label, entry);
			if (!model) {
				findings.push({
					kind: "missing-table",
					table: label,
					message:
						provider === "mongodb"
							? `No model is mapped to the collection "${label}".`
							: `Model "${label}" is missing.`,
				});
			}
		}
		if (!model) continue;

		const report = (
			kind: Exclude<ContractFinding["kind"], "missing-table">,
			column: string,
			problem: string,
		) => {
			if (findings.some((f) => f.kind === kind && f.table === label && f.column === column)) return;
			const message = `Field "${label}.${column}" ${problem}`;
			findings.push({ kind, table: label, column, message });
		};
		const codecOf = (field: ContractField) =>
			`${field.type?.codecId ?? "unknown"}${field.many ? " (a list)" : ""}`;

		entry.written.add("id");
		const id = model.fields.id;
		if (!id) report("missing-column", "id", "is missing.");
		else if (refusesGeneratedIds(id, input)) {
			report(
				"wrong-column-type",
				"id",
				`is ${codecOf(id)}, which cannot hold the ids Better Auth generates. Change its type, or set \`advanced.database.generateId\` to match it.`,
			);
		} else if (
			idGenerator !== undefined &&
			provider !== "mongodb" &&
			!mayBeOmitted(contract, model, "id")
		) {
			report(
				"unexpected-required-column",
				"id",
				`has no generator, but the adapter's \`idGenerator: "${idGenerator}"\` leaves ids to the contract. Add the matching \`@onCreate(...)\`.`,
			);
		}

		const additional = additionalFieldsOf(options, key);
		const serialIds = options.advanced?.database?.generateId === "serial";
		for (const [fieldKey, attribute] of Object.entries(table.fields)) {
			const name = attribute.fieldName || fieldKey;
			if (name === "id") continue;
			entry.written.add(name);
			const field = model.fields[name];
			if (!field) {
				report("missing-column", name, "is missing.");
				continue;
			}
			// Ids are typed "string" even when they are numbers, and some hold
			// one without declaring a reference (`activeOrganizationId`).
			const holdsId = attribute.references !== undefined || (serialIds && /Id$/.test(fieldKey));
			if (!holdsId && hasWrongType(attribute, field, provider, additional.has(fieldKey))) {
				report(
					"wrong-column-type",
					name,
					`is ${codecOf(field)}, which cannot hold the ${describeType(attribute.type)} Better Auth stores in it.`,
				);
			}
			if (
				attribute.required === false &&
				attribute.defaultValue === undefined &&
				!attribute.transform?.input &&
				!mayBeOmitted(contract, model, name)
			) {
				report(
					"optional-column-required",
					name,
					"is required, but Better Auth may leave it empty. Make it optional or give it a default.",
				);
			}
		}
	}

	for (const [label, { resolved, written }] of checked) {
		if (!resolved) continue;
		for (const name of Object.keys(resolved.fields)) {
			// The ORM writes the discriminator of a polymorphic model.
			if (written.has(name) || name === resolved.discriminator) continue;
			if (mayBeOmitted(contract, resolved, name)) continue;
			findings.push({
				kind: "unexpected-required-column",
				table: label,
				column: name,
				message: `Field "${label}.${name}" is required and has no default, but Better Auth never writes it. Make it optional or give it a default.`,
			});
		}
	}
	return findings;
}

/** Every finding, then how to fix them. */
export function formatContractFindings(findings: readonly ContractFinding[]): string {
	// `auth generate` adds what is missing, but never changes a field that is there.
	const editsNeeded = findings.some(({ kind }) => !kind.startsWith("missing-"));
	return [
		"[prisma8] The Prisma contract does not match your Better Auth configuration:",
		"",
		...findings.map((finding) => `  - ${finding.message}`),
		"",
		...(editsNeeded ? ["Correct the fields above that are not missing in your contract source."] : []),
		"Run `npx auth generate` to add what is missing, then `npx prisma contract emit`, and update the database (`npx prisma db update`, or a migration).",
	].join("\n");
}

/**
 * Registers the comparison as `adapter`'s Better Auth schema check. Better Auth
 * runs it before a request (`advanced.database.validateSchema: false` turns
 * that off) and in `auth check`.
 *
 * Does nothing for a client without a contract, or on Better Auth 1.7.2, which
 * has no schema checks.
 */
export function registerContractCheck(adapter: object, input: CompareContractInput): void {
	const { registerSchemaCheck, SchemaMismatchError } = core;
	if (!input.contract || !registerSchemaCheck || !SchemaMismatchError) return;
	const runtimeEnabled = input.options.advanced?.database?.validateSchema !== false;
	// Before 1.7.6 a registered check always runs before requests.
	if (!runtimeEnabled && !core.runtimeSchemaCheckFor) return;

	// The contract never changes while the client lives, so one comparison
	// serves every request.
	let verdict: { error?: Error } | undefined;
	const compare = (): { error?: Error } => {
		try {
			const findings = compareContract(input);
			if (findings.length === 0) return {};
			// Better Auth prints the message of this class only. Its own text is
			// about `prisma migrate`, so ours replaces it.
			const error = new SchemaMismatchError([], "prisma");
			return { error: Object.assign(error, { findings, message: formatContractFindings(findings) }) };
		} catch (error) {
			// A contract this check cannot read must not take the app down.
			const reason = error instanceof Error ? error.message : String(error);
			createLogger(input.options.logger).warn(
				`[prisma8] Could not compare the Prisma contract with the Better Auth configuration, so it was not checked: ${reason}`,
			);
			return {};
		}
	};
	registerSchemaCheck(
		adapter,
		() => {
			verdict ??= compare();
			return verdict.error ? Promise.reject(verdict.error) : undefined;
		},
		{ runtimeEnabled },
	);
}
