import { createRequire } from "node:module";
import type * as t from "@babel/types";
import type { GenerateContractOptions } from "./schema-generator";
import {
	type EmittedField,
	type EmittedForeignKey,
	type EmittedIndex,
	type EmittedRelation,
	fieldRef,
	type ResolvedModel,
	renderField,
	renderForeignKeyCall,
	renderIndexCall,
	renderMapEntry,
	renderModelDeclaration,
	renderRelationProperty,
	resolveModels,
	usesGenerators,
} from "./typescript-contract-generator";

/*
 * Structural merging into an existing Prisma 8 TypeScript contract.
 *
 * This module is a pure string-in, string-or-reason-out function: it never
 * touches the filesystem, and it never produces a "best effort" partial
 * result. Every code path either returns the complete, updated file, or a
 * specific reason it declined — the caller (`schema-generator.ts`) falls back
 * to its existing throw-with-manual-instructions behavior in the latter case.
 *
 * A wrong splice that corrupts a user's real contract is exactly the bug this
 * package shipped once already (silently replacing a user's `contract.ts`
 * with only the newly-added models). So every step below is a *recognizer*,
 * not a best-effort transform: the moment the file's shape stops matching
 * something this merger can reason about with certainty, it bails out with a
 * specific `unsupportedReason` rather than guessing.
 *
 * The file is parsed with `@babel/parser` (pure JS, `typescript` plugin), not
 * the user's own `typescript`: TypeScript 7 (the native port) no longer ships
 * the JS compiler API (`createSourceFile` & co.), so this works the same on TS
 * 6, TS 7, or none. It is loaded on first use so PSL-only consumers never load
 * it, and the `@babel/types` imports are type-only, so the emitted `.d.ts`
 * gains no dependency. All positions are Babel's `start`/`end` UTF-16 offsets.
 *
 * `planContractAdditions` is the one place that decides what a contract is
 * missing. `generateContractTypeScript` reports it and `mergeTypeScriptContract`
 * splices it, so the two cannot disagree about whether a file is up to date.
 */

export interface TypeScriptMergeAttempt {
	/** Set when the merge succeeded: the complete, updated file to write. */
	code?: string;
	/**
	 * Set when the file's structure doesn't match what this merger can safely
	 * handle. The caller falls back to its existing throw-with-manual-
	 * instructions behavior using this as the reason.
	 */
	unsupportedReason?: string;
}

/** What an existing model lacks. Column names are already the user's own field keys. */
export interface FieldAdditions {
	contractName: string;
	fields: EmittedField[];
	relations: EmittedRelation[];
	/** `ref` is the rendered reference to the target field. */
	foreignKeys: { fk: EmittedForeignKey; ref: string }[];
	indexes: EmittedIndex[];
	uniques: EmittedIndex[];
}

export interface ContractAdditions {
	missingModels: ResolvedModel[];
	additions: FieldAdditions[];
	/** Why some of `additions` may not really be missing, or cannot be added safely. */
	problems: string[];
}

/** The `const` behind a model, with the builder stages chained onto it. */
interface ModelDeclaration {
	/** The const's whole initializer: a new stage is chained after it. */
	init: t.Expression;
	modelCall: t.CallExpression;
	sql?: t.CallExpression | undefined;
	attributes?: t.CallExpression | undefined;
	relationSpecs: t.Node[];
	/** The `model(...)` call sits beside `defineContract(...)`, not inside its factory. */
	moduleLevel: boolean;
	/** So does the const the models map names, which other models refer to. */
	tokenAtModuleLevel: boolean;
}

interface ModelMapEntry {
	/** The full property node (`Name,` / `Name: Name,` / `Name: Name.relations({...})`). */
	property: t.ObjectProperty;
	kind: "bare" | "relations" | "opaque";
	relationsLiteral?: t.ObjectExpression | undefined;
	declaration: ModelDeclaration;
}

interface RecognizedContract {
	factory: t.ArrowFunctionExpression;
	block: t.BlockStatement;
	returnStatement: t.ReturnStatement;
	modelsObject: t.ObjectExpression;
	entries: Map<string, ModelMapEntry>;
}

/** What can be read statically of a model the contract already declares. */
interface ModelShape {
	/** Field key → column; `undefined` when the column cannot be read. */
	fields: Map<string, string | undefined>;
	relationNames: Set<string>;
	fieldsProblem?: string | undefined;
	relationsProblem?: string | undefined;
}

/** Thrown for a shape this merger does not recognize; the message is the reason. */
class Unsupported extends Error {}

function decline(reason: string): never {
	throw new Unsupported(reason);
}

// Babel types `start`/`end` as nullable, but the parser always sets them.
const start = (node: t.Node): number => node.start!;
const end = (node: t.Node): number => node.end!;

/** `obj.name` (non-computed, identifier property) → `name`; anything else → undefined. */
function memberName(node: t.Node): string | undefined {
	return node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier"
		? node.property.name
		: undefined;
}

/** Calls `visit` on every AST node below `node` (Babel has no built-in walker without @babel/traverse). */
function walk(node: unknown, visit: (node: t.Node) => void): void {
	if (Array.isArray(node)) {
		for (const child of node) walk(child, visit);
		return;
	}
	if (node === null || typeof node !== "object" || typeof (node as t.Node).type !== "string") return;
	visit(node as t.Node);
	for (const value of Object.values(node)) walk(value, visit);
}

/** Drops the wrappers that change a value's type or grouping but not the value. */
function unwrap(node: t.Node): t.Node {
	while (
		node.type === "ParenthesizedExpression" ||
		node.type === "TSAsExpression" ||
		node.type === "TSSatisfiesExpression" ||
		node.type === "TSNonNullExpression"
	) {
		node = node.expression;
	}
	return node;
}

/** The value of a string or substitution-free template literal. */
function stringValue(node: t.Node | undefined): string | undefined {
	if (node?.type === "StringLiteral") return node.value;
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
		return node.quasis[0]!.value.cooked ?? undefined;
	}
	return undefined;
}

/** A property's statically known key. */
function propertyKey(prop: t.ObjectProperty | t.ObjectMethod): string | undefined {
	if (prop.computed) return undefined;
	return prop.key.type === "Identifier" ? prop.key.name : stringValue(prop.key);
}

function findProperty(literal: t.ObjectExpression, name: string): t.ObjectProperty | undefined {
	return literal.properties.find(
		(p): p is t.ObjectProperty => p.type === "ObjectProperty" && propertyKey(p) === name,
	);
}

/** A pure text splice: either an insertion (start === end) or a replacement. */
interface Edit {
	start: number;
	end: number;
	text: string;
}

const insertAt = (position: number, text: string): Edit => ({ start: position, end: position, text });

/** One level of indentation, as the file itself writes it. */
function indentUnit(sourceText: string): string {
	return /^\t/m.test(sourceText) ? "\t" : "  ";
}

/** Leading whitespace of the line containing `pos`. */
function detectIndent(sourceText: string, pos: number): string {
	const lineStart = sourceText.lastIndexOf("\n", pos - 1) + 1;
	const line = sourceText.slice(lineStart, pos);
	const match = /^[ \t]*/.exec(line);
	return match ? match[0]! : "";
}

/** Prepends `prefix` to every non-empty line of `block`, whose own two-space levels become the file's. */
function withPrefix(sourceText: string, block: string, prefix: string): string {
	const unit = indentUnit(sourceText);
	return block
		.split("\n")
		.map((line) => {
			if (line.length === 0) return line;
			const depth = /^(?: {2})*/.exec(line)![0]!.length;
			return prefix + unit.repeat(depth / 2) + line.slice(depth);
		})
		.join("\n");
}

/**
 * Plans the edits to append one or more items to the end of an object or
 * array literal, matching its existing entries' indentation and trailing-
 * comma style (detected from the last existing item, or from the literal's
 * own indentation plus one level when it's currently empty).
 *
 * `items` are rendered text without a leading indent, each *with* its
 * trailing comma, since a `// note` may follow it.
 */
function planAppend(
	sourceText: string,
	literal: t.ObjectExpression | t.ArrayExpression,
	items: string[],
): Edit[] {
	const edits: Edit[] = [];
	const closePos = end(literal) - 1;
	const last = (literal.type === "ObjectExpression" ? literal.properties : literal.elements).at(-1);

	if (last) {
		const gap = sourceText.slice(end(last), closePos).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
		if (!gap.includes(",")) {
			// Existing last entry has no trailing comma — add one so the new
			// entries splice in as valid syntax rather than a missing separator.
			edits.push(insertAt(end(last), ","));
		}
	}

	const baseIndent = detectIndent(sourceText, start(literal));
	const lineStart = sourceText.lastIndexOf("\n", closePos - 1) + 1;
	const render = (prefix: string) =>
		items.map((item) => `${withPrefix(sourceText, item, prefix)}\n`).join("");

	// Something else shares the closing brace's line (a one-line literal such
	// as `{ Manufacturer }`, or a last entry ending on that line). New content
	// is multi-line, so break the line at the brace, the way a human editing
	// this by hand would.
	if (sourceText.slice(lineStart, closePos).trim() !== "") {
		edits.push(
			insertAt(closePos, `\n${render(baseIndent + indentUnit(sourceText))}${baseIndent}`),
		);
		return edits;
	}

	// The brace sits alone on its line: insert at the start of that line, so
	// the brace's own indentation stays intact after our inserted lines.
	const prefix = last
		? detectIndent(sourceText, start(last))
		: baseIndent + indentUnit(sourceText);
	edits.push(insertAt(lineStart, render(prefix)));
	return edits;
}

/** Applies non-overlapping edits; those at one position keep their given order. */
function applyEdits(sourceText: string, edits: Edit[]): string {
	const newline = sourceText.includes("\r\n") ? "\r\n" : "\n";
	let result = "";
	let position = 0;
	for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
		result += sourceText.slice(position, edit.start) + edit.text.replaceAll("\n", newline);
		position = edit.end;
	}
	return result + sourceText.slice(position);
}

/** The top-level `const <name> = <init>` of a block, exported or not. */
function findConst(block: t.BlockStatement | t.Program, name: string): t.Expression | undefined {
	for (const node of block.body) {
		// A module-level model may be exported: `export const User = model(...)`.
		const statement = node.type === "ExportNamedDeclaration" ? node.declaration : node;
		if (statement?.type !== "VariableDeclaration" || statement.kind !== "const") continue;
		if (statement.declarations.length !== 1) continue;
		const { id, init } = statement.declarations[0]!;
		if (id.type === "Identifier" && id.name === name) return init ?? undefined;
	}
	return undefined;
}

const isModelCall = (call: t.CallExpression): boolean =>
	call.callee.type === "Identifier" && call.callee.name === "model";

/**
 * Finds `const <name> = model("...", {...})` with any `.relations(...)` /
 * `.sql(...)` / `.attributes(...)` stages, following a const that chains onto
 * another (`const Category = CategoryBase.sql(...)`, which is how a model with
 * a foreign key to itself is written), and confirms it bottoms out in a
 * `model(...)` call. Looks in the factory's block first, then the module.
 */
function findModelDeclaration(
	block: t.BlockStatement,
	program: t.Program,
	name: string,
): ModelDeclaration | undefined {
	const local = findConst(block, name);
	const init = local ?? findConst(program, name);
	if (!init) return undefined;

	const stages: Pick<ModelDeclaration, "sql" | "attributes" | "relationSpecs"> = { relationSpecs: [] };
	const seen = new Set([name]);
	const tokenAtModuleLevel = local === undefined;
	let moduleLevel = tokenAtModuleLevel;
	let expr: t.Expression = init;
	for (;;) {
		if (expr.type === "CallExpression" && isModelCall(expr)) {
			return { init, modelCall: expr, moduleLevel, tokenAtModuleLevel, ...stages };
		}
		if (expr.type === "Identifier") {
			if (seen.has(expr.name)) return undefined;
			seen.add(expr.name);
			const inner: t.Expression | undefined = moduleLevel ? undefined : findConst(block, expr.name);
			const next: t.Expression | undefined = inner ?? findConst(program, expr.name);
			if (!next) return undefined;
			moduleLevel = inner === undefined;
			expr = next;
			continue;
		}
		if (expr.type !== "CallExpression" || expr.callee.type !== "MemberExpression") return undefined;
		const method = memberName(expr.callee);
		if (method === "relations") stages.relationSpecs.push(...expr.arguments);
		// A later stage replaces an earlier one, and the outermost is visited first.
		else if (method === "sql" || method === "attributes") stages[method] ??= expr;
		else return undefined;
		expr = expr.callee.object as t.Expression;
	}
}

/** Recognizes `Name: Name.relations({...})`, given the property key `name`. */
function matchRelationsCall(init: t.Node, name: string): t.ObjectExpression | undefined {
	if (
		init.type === "CallExpression" &&
		init.callee.type === "MemberExpression" &&
		init.callee.object.type === "Identifier" &&
		init.callee.object.name === name &&
		memberName(init.callee) === "relations" &&
		init.arguments.length === 1 &&
		init.arguments[0]!.type === "ObjectExpression"
	) {
		return init.arguments[0];
	}
	return undefined;
}

/**
 * Loads the parser on first use. Synchronous, because
 * `generateContractTypeScript` is.
 */
function parseContract(source: string): t.File {
	const { parse } = createRequire(import.meta.url)("@babel/parser") as typeof import("@babel/parser");
	try {
		return parse(source, {
			sourceType: "module",
			plugins: ["typescript"],
			// Keep `( ... )` as its own node, so `return ({...})` is refused like
			// any other non-literal rather than silently unwrapped.
			createParenthesizedExpressions: true,
			attachComment: false,
		});
	} catch (error) {
		return decline(`the existing contract could not be parsed: ${(error as Error).message}`);
	}
}

/** Recognizes the whole file, or declines with the first shape that doesn't match. */
function recognizeContract(file: t.File, existingSource: string): RecognizedContract {
	// 1. Exactly one `defineContract(...)` call.
	const calls: t.CallExpression[] = [];
	walk(file.program, (node) => {
		if (
			node.type === "CallExpression" &&
			node.callee.type === "Identifier" &&
			node.callee.name === "defineContract"
		) {
			calls.push(node);
		}
	});

	if (calls.length === 0) {
		decline("no defineContract(...) call was found in the existing contract");
	}
	if (calls.length > 1) {
		decline(
			`found ${calls.length} defineContract(...) calls in the existing contract — expected exactly one`,
		);
	}
	const call = calls[0]!;

	// 2. Second argument is an arrow function with a block body.
	if (call.arguments.length < 2) {
		decline("defineContract(...)'s second argument (the factory function) is missing");
	}
	const factory = call.arguments[1]!;
	if (factory.type !== "ArrowFunctionExpression") {
		return decline("defineContract(...)'s second argument is not an arrow function");
	}
	if (factory.body.type !== "BlockStatement") {
		return decline(
			"defineContract(...)'s factory function does not have a block body ({ ... }) — implicit-return arrow functions are not supported",
		);
	}
	const block = factory.body;

	// 3. Last statement is `return { ..., models: {...} }`.
	const lastStatement = block.body.at(-1);
	if (!lastStatement) {
		return decline("defineContract(...)'s factory function body is empty");
	}
	if (lastStatement.type !== "ReturnStatement" || !lastStatement.argument) {
		return decline(
			"the last statement in defineContract(...)'s factory is not a `return` of an object literal",
		);
	}
	const returnExpr = lastStatement.argument;
	if (returnExpr.type !== "ObjectExpression") {
		return decline("defineContract(...)'s factory does not return an object literal");
	}
	const modelsProp = returnExpr.properties.find(
		(p): p is t.ObjectProperty =>
			p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier" && p.key.name === "models",
	);
	if (!modelsProp) {
		return decline("the returned object literal has no `models` property");
	}
	if (modelsProp.shorthand || modelsProp.value.type !== "ObjectExpression") {
		return decline(
			"the `models` property is not an object literal (a spread, a variable reference and computed keys are not supported)",
		);
	}
	const modelsObject = modelsProp.value;

	// 4. Recognize every property in the `models` object literal.
	const found = new Map<string, Omit<ModelMapEntry, "declaration">>();
	for (const prop of modelsObject.properties) {
		if (prop.type === "ObjectProperty") {
			if (prop.computed || prop.key.type !== "Identifier") {
				const keyText = existingSource.slice(start(prop.key), end(prop.key));
				return decline(
					`the "models" map has a property with a non-identifier key (${prop.computed ? `[${keyText}]` : keyText}), which cannot be safely resolved to a model name`,
				);
			}
			const propName = prop.key.name;
			const init = prop.value;
			if (prop.shorthand || (init.type === "Identifier" && init.name === propName)) {
				found.set(propName, { property: prop, kind: "bare" });
				continue;
			}
			const relationsLiteral = matchRelationsCall(init, propName);
			if (relationsLiteral) {
				found.set(propName, { property: prop, kind: "relations", relationsLiteral });
				continue;
			}
			// A known name with an unrecognized value shape (a spread, a
			// ternary, a call to something other than `.relations`) — leave it
			// alone; only fatal if the missing work needs to modify it (checked
			// when the relations are spliced).
			found.set(propName, { property: prop, kind: "opaque" });
			continue;
		}
		// A spread or any other element we cannot attribute to one model name —
		// we cannot safely tell which models it might already cover, so the
		// whole merge is unsupported rather than risking a duplicate entry.
		return decline(
			`the "models" map contains an entry this merger cannot statically identify by name (${existingSource.slice(start(prop), end(prop))}), so it cannot safely determine which models already exist`,
		);
	}

	// 5. Every entry must trace back to a real `const <Name> = model(...)`
	// declaration at the top level of the factory body — or of the module,
	// where a contract using `entities` (RLS policies, `rlsEnabled`) has to
	// declare its models so the scaffold can reference them.
	const entries = new Map<string, ModelMapEntry>();
	for (const [name, entry] of found) {
		const declaration = findModelDeclaration(block, file.program, name);
		if (!declaration) {
			return decline(
				`could not find a top-level "const ${name} = model(...)" declaration backing the "${name}" entry in the models map (unusual binding, destructuring, or re-export are not supported)`,
			);
		}
		entries.set(name, { ...entry, declaration });
	}
	return { factory, block, returnStatement: lastStatement, modelsObject, entries };
}

/** Reads the parts of a parsed contract that decide what it already declares. */
class ContractReader {
	private readonly consts = new Map<string, t.Node | undefined>();
	/** `naming: { columns: "snake_case" }`, which names every column without its own. */
	private readonly snakeColumns: boolean;

	constructor(
		private readonly file: t.File,
		private readonly source: string,
	) {
		let scaffold: t.Node | undefined;
		walk(file.program, (node) => {
			if (node.type === "VariableDeclaration" && node.kind === "const") {
				for (const { id, init } of node.declarations) {
					if (id.type !== "Identifier") continue;
					// Two consts of one name in different scopes: resolve neither.
					this.consts.set(id.name, this.consts.has(id.name) ? undefined : (init ?? undefined));
				}
			}
			if (
				node.type === "CallExpression" &&
				node.callee.type === "Identifier" &&
				node.callee.name === "defineContract"
			) {
				scaffold ??= node.arguments[0];
			}
		});
		const naming = this.objectAt(this.objectAt(scaffold), "naming");
		const columns = naming && findProperty(naming, "columns")?.value;
		this.snakeColumns = stringValue(columns && this.resolve(columns)) === "snake_case";
	}

	/** Follows wrappers and identifiers to the value they stand for. */
	resolve(node: t.Node): t.Node {
		const seen = new Set<string>();
		let value = unwrap(node);
		while (value.type === "Identifier" && !seen.has(value.name)) {
			seen.add(value.name);
			const init = this.consts.get(value.name);
			if (!init) break;
			value = unwrap(init);
		}
		return value;
	}

	/** `node` (or its property `name`) as an object literal, if it is one. */
	private objectAt(node: t.Node | undefined, name?: string): t.ObjectExpression | undefined {
		if (!node) return undefined;
		const value = this.resolve(node);
		if (value.type !== "ObjectExpression") return undefined;
		if (name === undefined) return value;
		return this.objectAt(findProperty(value, name)?.value);
	}

	/** Prisma's own `snake_case` rule, so a derived column name compares equal. */
	columnFor(key: string): string {
		if (!this.snakeColumns) return key;
		return [...key]
			.map((char, i, chars) => {
				const lower = char.toLowerCase();
				if (char === lower || i === 0) return lower;
				const isLower = (c: string | undefined) => c !== undefined && c === c.toLowerCase();
				return isLower(chars[i - 1]) || isLower(chars[i + 1]) ? `_${lower}` : lower;
			})
			.join("");
	}

	/** The entries of an object literal, spreads of readable literals included. */
	private entriesOf(node: t.Node, into: Map<string, t.Node>): string | undefined {
		const value = this.resolve(node);
		if (value.type !== "ObjectExpression") return this.quote(node);
		let problem: string | undefined;
		for (const prop of value.properties) {
			if (prop.type === "SpreadElement") {
				problem ??= this.entriesOf(prop.argument, into);
				continue;
			}
			const key = propertyKey(prop);
			if (key === undefined) problem ??= this.quote(prop);
			else into.set(key, prop.type === "ObjectProperty" ? prop.value : prop);
		}
		return problem;
	}

	private quote(node: t.Node): string {
		const text = this.source.slice(start(node), end(node)).replace(/\s+/g, " ");
		return `\`${text.length > 60 ? `${text.slice(0, 60)}…` : text}\``;
	}

	/** A field's column, or `undefined` when its builder chain is not one we can read. */
	private columnOf(key: string, node: t.Node): string | undefined {
		let expr = this.resolve(node);
		let explicit: t.Node | undefined;
		while (expr.type === "CallExpression" && expr.callee.type === "MemberExpression") {
			const receiver = unwrap(expr.callee.object);
			// `field.column(type.X())` is the start of the chain; any other
			// `.column("name")` renames, and the last call wins.
			if (receiver.type === "Identifier" ? receiver.name === "field" : memberName(receiver) === "field") {
				return explicit ? stringValue(this.resolve(explicit)) : this.columnFor(key);
			}
			if (memberName(expr.callee) === "column") explicit ??= expr.arguments[0];
			expr = this.resolve(receiver);
		}
		return undefined;
	}

	shapeOf(name: string, modelCall: t.CallExpression, relationSpecs: t.Node[]): ModelShape {
		const shape: ModelShape = { fields: new Map(), relationNames: new Set() };
		const input = this.objectAt(modelCall.arguments.at(-1));
		const fields = input && findProperty(input, "fields")?.value;
		if (!fields) {
			shape.fieldsProblem = `the fields of "${name}" are not written as an object literal`;
			return shape;
		}

		const values = new Map<string, t.Node>();
		const unreadable = this.entriesOf(fields, values);
		for (const [key, value] of values) shape.fields.set(key, this.columnOf(key, value));
		const unknown = [...shape.fields].find(([, column]) => column === undefined);
		if (unreadable) {
			shape.fieldsProblem = `"${name}" declares fields through ${unreadable}, which cannot be read without running it`;
		} else if (unknown) {
			shape.fieldsProblem = `the column of "${name}.${unknown[0]}" cannot be read without running the contract`;
		}

		const relations = findProperty(input, "relations")?.value;
		const names = new Map<string, t.Node>();
		for (const spec of relations ? [...relationSpecs, relations] : relationSpecs) {
			const problem = this.entriesOf(spec, names);
			if (problem) {
				shape.relationsProblem ??= `"${name}" declares relations through ${problem}, which cannot be read without running it`;
			}
		}
		for (const key of names.keys()) shape.relationNames.add(key);
		return shape;
	}

	/** Every `model("Name", …)` in the file, for a contract whose structure is not recognized. */
	looseShapes(namespace: string | undefined): Map<string, ModelShape> {
		const calls = new Map<string, t.CallExpression[]>();
		walk(this.file.program, (node) => {
			if (node.type !== "CallExpression" || !isModelCall(node)) return;
			const name = stringValue(node.arguments[0]);
			if (name !== undefined) calls.set(name, [...(calls.get(name) ?? []), node]);
		});

		const shapes = new Map<string, ModelShape>();
		for (const [name, all] of calls) {
			const inNamespace = all.filter((call) => {
				const input = this.objectAt(call.arguments.at(-1));
				const declared = stringValue(input && findProperty(input, "namespace")?.value);
				return (declared === "public" ? undefined : declared) === namespace;
			});
			const candidates = all.length > 1 ? inNamespace : all;
			shapes.set(
				name,
				candidates.length === 1
					? this.shapeOf(name, candidates[0]!, [])
					: {
							fields: new Map(),
							relationNames: new Set(),
							fieldsProblem: `the contract declares ${all.length} models named "${name}"`,
						},
			);
		}
		return shapes;
	}
}

/** The shapes of the models a recognized contract returns. */
function shapesOf(contract: RecognizedContract, reader: ContractReader): Map<string, ModelShape> {
	return new Map(
		[...contract.entries].map(([name, { declaration, relationsLiteral }]) => [
			name,
			reader.shapeOf(
				name,
				declaration.modelCall,
				relationsLiteral ? [...declaration.relationSpecs, relationsLiteral] : declaration.relationSpecs,
			),
		]),
	);
}

/** Compares what Better Auth needs against what the contract declares. */
function planAdditions(
	models: ResolvedModel[],
	shapes: Map<string, ModelShape>,
	columnFor: (key: string) => string = (key) => key,
): ContractAdditions {
	/** The key an existing model declares `column` under, if it does. */
	const existingKey = (shape: ModelShape, column: string): string | undefined => {
		if (shape.fields.has(column)) return column;
		const physical = columnFor(column);
		for (const [key, value] of shape.fields) {
			if (value !== undefined && (value === column || value === physical)) return key;
		}
		return undefined;
	};
	const keyOf = (model: string, column: string): string => {
		const shape = shapes.get(model);
		return (shape && existingKey(shape, column)) ?? column;
	};

	// Everything we add addresses a field by the key the user gave it.
	const needed = models.map((model): ResolvedModel => {
		const own = (column: string) => keyOf(model.contractName, column);
		const ownColumns = (index: EmittedIndex) => ({ ...index, columns: index.columns.map(own) });
		return {
			...model,
			relations: model.relations.map((r) =>
				r.kind === "belongsTo"
					? { ...r, column: own(r.column), to: keyOf(r.target, r.to ?? "id") }
					: { ...r, column: keyOf(r.target, r.column) },
			),
			foreignKeys: model.foreignKeys.map((fk) => ({
				...fk,
				column: own(fk.column),
				targetField: keyOf(fk.targetName, fk.targetField),
			})),
			indexes: model.indexes.map(ownColumns),
			uniques: model.uniques.map(ownColumns),
		};
	});

	const missingModels = needed.filter((model) => !shapes.has(model.contractName));
	const missingNames = new Set(missingModels.map((model) => model.contractName));
	const missingFields = new Map<string, EmittedField[]>();
	for (const model of needed) {
		const shape = shapes.get(model.contractName);
		if (!shape) continue;
		missingFields.set(
			model.contractName,
			model.fields.filter((field) => existingKey(shape, field.name) === undefined),
		);
	}
	const isMissing = (model: string, column: string) =>
		missingFields.get(model)?.some((field) => field.name === column) ?? false;

	/**
	 * Two consts whose initializers read each other's `refs` have no inferable
	 * type (TS7022), so a reference that would close such a loop names the
	 * model instead.
	 */
	const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
		if (from === to) return true;
		if (seen.has(from)) return false;
		seen.add(from);
		const model = needed.find((m) => m.contractName === from);
		return model?.foreignKeys.some((fk) => reaches(fk.targetName, to, seen)) ?? false;
	};

	const problems = new Set<string>();
	const additions: FieldAdditions[] = [];
	for (const model of needed) {
		const { contractName } = model;
		const shape = shapes.get(contractName);
		if (!shape) continue;
		const fields = missingFields.get(contractName)!;
		const relations = model.relations.filter(
			(r) =>
				missingNames.has(r.target) ||
				(r.kind === "belongsTo" ? isMissing(contractName, r.column) : isMissing(r.target, r.column)),
		);
		if (fields.length === 0 && relations.length === 0) continue;

		if (fields.length > 0 && shape.fieldsProblem) problems.add(shape.fieldsProblem);
		else if (fields.some((field) => field.name === "id")) {
			problems.add(
				`"${contractName}" has no "id" field, and adding a primary key to an existing model is not something to do automatically`,
			);
		}
		for (const field of fields) {
			if (shape.relationNames.has(field.name)) {
				problems.add(`"${contractName}" already has a relation named "${field.name}", the name of a field it needs`);
			}
		}
		if (relations.length > 0 && shape.relationsProblem) problems.add(shape.relationsProblem);

		// The user may already use the name for something of their own.
		const taken = new Set([
			...shape.fields.keys(),
			...shape.relationNames,
			...fields.map((field) => field.name),
		]);
		const named = relations.map((relation) => {
			const base = taken.has(relation.name) ? `${relation.name}_${relation.column}` : relation.name;
			let name = base;
			for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
			taken.add(name);
			return { ...relation, name };
		});

		const onMissing = (index: EmittedIndex) =>
			index.columns.some((column) => isMissing(contractName, column));
		additions.push({
			contractName,
			fields,
			relations: named,
			foreignKeys: model.foreignKeys
				.filter((fk) => isMissing(contractName, fk.column))
				.map((fk) => ({
					fk,
					ref: reaches(fk.targetName, contractName)
						? `constraints.ref(${JSON.stringify(fk.targetName)}, ${JSON.stringify(fk.targetField)})`
						: fieldRef(fk.targetName, fk.targetField),
				})),
			indexes: model.indexes.filter(onMissing),
			uniques: model.uniques.filter(onMissing),
		});
	}
	return { missingModels, additions, problems: [...problems] };
}

/** What `existingSource` lacks of `models`. Never throws: what cannot be read is a `problem`. */
export function planContractAdditions(existingSource: string, models: ResolvedModel[]): ContractAdditions {
	const unlessUnsupported = <T>(read: () => T): T | string => {
		try {
			return read();
		} catch (error) {
			if (error instanceof Unsupported) return error.message;
			throw error;
		}
	};

	const file = unlessUnsupported(() => parseContract(existingSource));
	if (typeof file === "string") {
		// Without a syntax tree only the model names can be guessed at.
		const names = [...existingSource.matchAll(/\bmodel\s*\(\s*(["'`])([^"'`]+)\1/g)].map((m) => m[2]!);
		const shapes = new Map(
			names.map((name) => [
				name,
				{ fields: new Map(), relationNames: new Set<string>(), fieldsProblem: file },
			]),
		);
		return planAdditions(models, shapes);
	}

	const reader = new ContractReader(file, existingSource);
	const contract = unlessUnsupported(() => recognizeContract(file, existingSource));
	const shapes =
		typeof contract === "string" ? reader.looseShapes(models[0]?.namespace) : shapesOf(contract, reader);
	return planAdditions(models, shapes, (key) => reader.columnFor(key));
}

/** Names a block or module declares itself (consts, functions, classes), imports excluded. */
function declaredNames(block: t.BlockStatement | t.Program): Set<string> {
	const names = new Set<string>();
	for (const node of block.body) {
		const statement = node.type === "ExportNamedDeclaration" ? node.declaration : node;
		if (statement?.type === "VariableDeclaration") {
			for (const { id } of statement.declarations) {
				// Destructuring counts too: over-reporting only makes us decline.
				walk(id, (n) => n.type === "Identifier" && names.add(n.name));
			}
		} else if (statement?.type === "FunctionDeclaration" || statement?.type === "ClassDeclaration") {
			if (statement.id) names.add(statement.id.name);
		}
	}
	return names;
}

/** Plans adding `names` to a destructured parameter, skipping those it already binds. */
function planBindings(
	sourceText: string,
	params: t.ArrowFunctionExpression["params"],
	names: string[],
	what: string,
): Edit[] {
	const param = params.length === 1 ? params[0]! : undefined;
	// `({ ... } = {})` — the default doesn't change which names are bound.
	const pattern = param?.type === "AssignmentPattern" ? param.left : param;
	if (pattern?.type !== "ObjectPattern") {
		return decline(
			`${what} parameter is not a destructured object pattern ({ ${names.join(", ")}, ... }), so this merger cannot safely bring ${names.join(", ")} into scope for the new code`,
		);
	}
	const bound = new Map<string, string | undefined>();
	for (const el of pattern.properties) {
		if (el.type !== "ObjectProperty") continue;
		const local = el.value.type === "AssignmentPattern" ? el.value.left : el.value;
		if (local.type === "Identifier") bound.set(local.name, propertyKey(el));
	}
	const renamed = names.find((name) => bound.has(name) && bound.get(name) !== name);
	if (renamed) {
		decline(`${what} parameter binds the name "${renamed}" to something else, which the new code needs`);
	}
	const toAdd = names.filter((name) => !bound.has(name)).join(", ");
	if (toAdd === "") return [];

	const last = pattern.properties.at(-1);
	if (last?.type === "RestElement") {
		decline(
			`${what} parameter ends in a rest element (${sourceText.slice(start(last), end(last))}), so ${toAdd} cannot be added after it`,
		);
	}
	if (last) return [insertAt(end(last), `, ${toAdd}`)];
	// Babel's pattern `end` includes a `: Type` annotation; the brace is before it.
	const closeBrace = sourceText.lastIndexOf("}", (pattern.typeAnnotation?.start ?? end(pattern)) - 1);
	return [insertAt(closeBrace, toAdd)];
}

/** The object literal an arrow function returns, in either body form. */
function returnedObject(fn: t.ArrowFunctionExpression): t.ObjectExpression | undefined {
	let value: t.Node | null | undefined = fn.body;
	if (value.type === "BlockStatement") {
		// More than the `return` could be computing what is returned.
		const only = value.body.length === 1 ? value.body[0] : undefined;
		value = only?.type === "ReturnStatement" ? only.argument : undefined;
	}
	const literal = value && unwrap(value);
	return literal?.type === "ObjectExpression" ? literal : undefined;
}

/**
 * Plans adding constraints to a model's `.sql(...)` or `.attributes(...)`
 * stage: into its lists when it has them, turning a plain object into the
 * callback form that `cols`/`constraints` come from, or as a new stage.
 */
function planStage(
	sourceText: string,
	name: string,
	stage: { method: "sql" | "attributes"; helpers: string[]; call: t.CallExpression | undefined; appendAt: t.Node },
	lists: Record<string, string[]>,
): Edit[] {
	const groups = Object.entries(lists).filter(([, items]) => items.length > 0);
	if (groups.length === 0) return [];
	const { method, helpers, call } = stage;
	const callback = `({ ${helpers.join(", ")} }) => (`;
	const unit = indentUnit(sourceText);
	const newList = ([key, items]: [string, string[]]) =>
		`${key}: [\n${items.map((item) => withPrefix("", item, "  ")).join("\n")}\n],`;

	if (!call) {
		const base = detectIndent(sourceText, start(stage.appendAt)) + unit;
		const body = groups.map((group) => withPrefix(sourceText, newList(group), base + unit)).join("\n");
		return [insertAt(end(stage.appendAt), `\n${base}.${method}(${callback}{\n${body}\n${base}}))`)];
	}

	const arg = call.arguments.length === 1 ? call.arguments[0]! : undefined;
	const literal =
		arg?.type === "ObjectExpression" ? arg : arg?.type === "ArrowFunctionExpression" ? returnedObject(arg) : undefined;
	if (!arg || !literal) {
		return decline(
			`"${name}"'s .${method}(...) is not given an object literal, or a callback that only returns one, so its ${groups.map(([key]) => key).join(" and ")} cannot be extended`,
		);
	}

	const edits: Edit[] = [];
	const wrap = arg.type === "ObjectExpression";
	if (wrap) edits.push(insertAt(start(literal), callback));
	else edits.push(...planBindings(sourceText, (arg as t.ArrowFunctionExpression).params, helpers, `"${name}"'s .${method}(...) callback`));

	const newLists: string[] = [];
	for (const [key, items] of groups) {
		const existing = findProperty(literal, key);
		const list = existing && unwrap(existing.value);
		if (list?.type === "ArrayExpression") {
			edits.push(...planAppend(sourceText, list, items));
			continue;
		}
		// Written some other way, or perhaps supplied by a spread, method or
		// computed key: a second `key` would silently replace it.
		const unclear = literal.properties.some((p) => p.type === "SpreadElement" || propertyKey(p) === undefined);
		if (existing || unclear || literal.properties.some((p) => p.type === "ObjectMethod")) {
			decline(`"${name}"'s .${method}(...) does not write its ${key} as an array literal, so it cannot be extended`);
		}
		newLists.push(newList([key, items]));
	}
	if (newLists.length > 0) edits.push(...planAppend(sourceText, literal, newLists));
	if (wrap) edits.push(insertAt(end(literal), ")"));
	return edits;
}

/** Plans the edits that put `names` in module scope, for a model declared there. */
function planImports(program: t.Program, declared: Set<string>, names: string[]): Edit[] {
	const imported = builderImports(program);
	const missing = names.filter((name) => !imported.has(name));
	if (missing.length === 0) return [];
	const clash = missing.find((name) => declared.has(name));
	if (clash) decline(`the module declares its own "${clash}", which the new code needs from the contract builder`);
	const last = program.body
		.filter(isBuilderImport)
		.map((node) => node.specifiers.at(-1))
		.find((specifier) => specifier?.type === "ImportSpecifier");
	if (!last) {
		return decline(
			`models are declared at module level, but no named import from the contract builder was found to add ${missing.join(", ")} to`,
		);
	}
	return [insertAt(end(last), `, ${missing.join(", ")}`)];
}

const isBuilderImport = (node: t.Statement): node is t.ImportDeclaration =>
	node.type === "ImportDeclaration" &&
	node.importKind !== "type" &&
	node.source.value.endsWith("/contract-builder");

/** The contract builder's exports a module imports under their own names. */
function builderImports(program: t.Program): Set<string> {
	const names = new Set<string>();
	for (const node of program.body) {
		if (!isBuilderImport(node)) continue;
		for (const specifier of node.specifiers) {
			if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
			const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
			if (specifier.local.name === imported) names.add(imported);
		}
	}
	return names;
}

/** Plans one existing model's new fields and the constraints that go with them. */
function planFieldAdditions(
	sourceText: string,
	contract: RecognizedContract,
	addition: FieldAdditions,
): Edit[] {
	const { contractName, fields } = addition;
	if (fields.length === 0) return [];
	const { declaration } = contract.entries.get(contractName)!;

	const input = unwrap(declaration.modelCall.arguments.at(-1)!);
	const property = input.type === "ObjectExpression" ? findProperty(input, "fields") : undefined;
	const literal = property && unwrap(property.value);
	if (literal?.type !== "ObjectExpression") {
		return decline(
			`the fields of "${contractName}" are declared in a separate variable, which other models may share`,
		);
	}

	for (const { fk, ref } of addition.foreignKeys) {
		// A module-level const cannot see one declared inside the factory.
		const target = contract.entries.get(fk.targetName)?.declaration;
		if (declaration.tokenAtModuleLevel && !target?.tokenAtModuleLevel && !ref.startsWith("constraints.")) {
			decline(
				`"${contractName}" is declared at module level and needs a foreign key to "${fk.targetName}", which is only in scope inside the factory`,
			);
		}
	}

	return [
		...planAppend(sourceText, literal, fields.map(renderField)),
		...planStage(
			sourceText,
			contractName,
			{
				method: "attributes",
				helpers: ["fields", "constraints"],
				call: declaration.attributes,
				appendAt: declaration.modelCall,
			},
			{ uniques: addition.uniques.map((unique) => `${renderIndexCall(unique, "unique", "fields")},`) },
		),
		...planStage(
			sourceText,
			contractName,
			{
				method: "sql",
				helpers: ["cols", "constraints"],
				call: declaration.sql,
				appendAt: declaration.init,
			},
			{
				indexes: addition.indexes.map((index) => `${renderIndexCall(index, "index", "cols")},`),
				foreignKeys: addition.foreignKeys.map(({ fk, ref }) => `${renderForeignKeyCall(fk, ref)},`),
			},
		),
	];
}

/** Plans one existing model's new relations, in its entry of the `models` map. */
function planRelationAdditions(
	sourceText: string,
	contract: RecognizedContract,
	{ contractName: name, relations }: FieldAdditions,
): Edit[] {
	if (relations.length === 0) return [];
	const entry = contract.entries.get(name)!;
	if (entry.kind === "opaque") {
		return decline(
			`the "${name}" entry in the models map is not a bare reference or a ".relations({...})" call, and a new relation needs to be added to it — this merger will not guess how to splice into an unrecognized shape`,
		);
	}
	const properties = relations.map((r) => renderRelationProperty(r, 0));
	if (entry.kind === "relations") {
		return planAppend(sourceText, entry.relationsLiteral!, properties);
	}
	// kind === "bare": rewrite `Name,` / `Name: Name,` in place to
	// `Name: Name.relations({...})` — a small, position-bounded
	// replacement of just this one property.
	const prop = entry.property;
	const propPrefix = detectIndent(sourceText, start(prop));
	const innerPrefix = propPrefix + indentUnit(sourceText);
	const body = properties.map((p) => withPrefix(sourceText, p, innerPrefix)).join("\n");
	return [
		{
			start: start(prop),
			end: end(prop),
			text: `${name}: ${name}.relations({\n${body}\n${propPrefix}})`,
		},
	];
}

/** Plans the edits that bring the helpers the new code uses into scope. */
function planHelpers(
	sourceText: string,
	program: t.Program,
	contract: RecognizedContract,
	{ missingModels, additions }: ContractAdditions,
): Edit[] {
	const helpersFor = (fields: EmittedField[]) =>
		fields.length === 0
			? []
			: ["field", "type", ...(fields.some((f) => f.expression.includes("gen.")) ? ["gen"] : [])];
	const fieldsAt = (moduleLevel: boolean) =>
		additions
			.filter((a) => contract.entries.get(a.contractName)!.declaration.moduleLevel === moduleLevel)
			.flatMap((a) => a.fields);

	const inFactory = new Set<string>();
	if (missingModels.length > 0) for (const name of ["field", "model", "type"]) inFactory.add(name);
	for (const name of helpersFor(fieldsAt(false))) inFactory.add(name);
	if (usesGenerators(missingModels)) inFactory.add("gen");
	if ([...missingModels, ...additions].some((m) => m.relations.length > 0)) inFactory.add("rel");

	const declaredInModule = declaredNames(program);
	const edits = planImports(program, declaredInModule, helpersFor(fieldsAt(true)));

	const declaredInFactory = declaredNames(contract.block);
	const shadowed = [...inFactory].find((name) => declaredInFactory.has(name));
	if (shadowed) decline(`defineContract(...)'s factory declares its own "${shadowed}", which the new code needs`);

	const { params } = contract.factory;
	const imported = builderImports(program);
	const boundLocally = new Set<string>();
	for (const param of params) walk(param, (node) => node.type === "Identifier" && boundLocally.add(node.name));
	// A module-level import serves as well, unless the parameter rebinds the name.
	const needed = [...inFactory].filter((name) => boundLocally.has(name) || !imported.has(name));
	if (needed.length > 0) edits.push(...planBindings(sourceText, params, needed, "defineContract(...)'s factory"));
	return edits;
}

function mergeOrDecline(existingSource: string, generatorOptions: GenerateContractOptions): string {
	const file = parseContract(existingSource);
	const contract = recognizeContract(file, existingSource);
	const reader = new ContractReader(file, existingSource);

	// The same resolution `generateContractTypeScript` uses for a fresh file.
	const plan = planAdditions(
		resolveModels({ ...generatorOptions, existingSchema: existingSource }),
		shapesOf(contract, reader),
		(key) => reader.columnFor(key),
	);
	const { missingModels, additions, problems } = plan;

	// Nothing to do — every model Better Auth needs is already present with
	// every field it needs. Safe idempotent no-op.
	if (missingModels.length === 0 && additions.length === 0) return existingSource;
	if (problems.length > 0) decline(problems.join("; "));

	// A const of that name that the models map does not return: declaring the
	// model again would clash with it, or shadow it.
	const declared = new Set([...declaredNames(contract.block), ...declaredNames(file.program)]);
	const clash = missingModels.find((model) => declared.has(model.contractName));
	if (clash) {
		decline(
			`the contract already declares a "${clash.contractName}" that the models map does not include, so the "${clash.contractName}" model cannot be added`,
		);
	}
	// Relations and foreign keys go through the target's token, which only a
	// model created with a name has.
	for (const { relations, foreignKeys = [] } of [...missingModels, ...additions]) {
		const targets = [...relations.map((r) => r.target), ...foreignKeys.map((f) => ("fk" in f ? f.fk : f).targetName)];
		for (const target of targets) {
			const modelCall = contract.entries.get(target)?.declaration.modelCall;
			if (modelCall && stringValue(modelCall.arguments[0]) === undefined) {
				decline(`"${target}" is not declared with its name (model("${target}", ...)), so no relation can refer to it`);
			}
		}
	}

	const edits = planHelpers(existingSource, file.program, contract, plan);
	for (const addition of additions) {
		edits.push(
			...planFieldAdditions(existingSource, contract, addition),
			...planRelationAdditions(existingSource, contract, addition),
		);
	}

	if (missingModels.length > 0) {
		// New model declarations, inserted right before the `return` statement…
		const returnStart = start(contract.returnStatement);
		const prefix = detectIndent(existingSource, returnStart);
		const lineStart = existingSource.lastIndexOf("\n", returnStart - 1) + 1;
		const declarations = missingModels
			.map((model) => `${withPrefix(existingSource, renderModelDeclaration(model, 0), prefix)}\n\n`)
			.join("");
		if (existingSource.slice(lineStart, returnStart).trim() === "") {
			edits.push(insertAt(lineStart, declarations));
		} else {
			// The `return` shares its line with the factory's opening brace.
			edits.push(insertAt(returnStart, `\n${declarations}${prefix}`));
		}
		// …and their entries in the `models` map.
		const newEntries = missingModels.map((model) => renderMapEntry(model, 0));
		edits.push(...planAppend(existingSource, contract.modelsObject, newEntries));
	}
	return applyEdits(existingSource, edits);
}

export async function mergeTypeScriptContract(opts: {
	existingSource: string;
	/** Everything generateContractTypeScript needs to render new models/relations. */
	generatorOptions: GenerateContractOptions;
}): Promise<TypeScriptMergeAttempt> {
	try {
		return { code: mergeOrDecline(opts.existingSource, opts.generatorOptions) };
	} catch (error) {
		if (error instanceof Unsupported) return { unsupportedReason: error.message };
		throw error;
	}
}
