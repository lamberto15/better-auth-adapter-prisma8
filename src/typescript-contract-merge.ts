import type * as t from "@babel/types";
import type { GenerateContractOptions } from "./schema-generator";
import {
	type EmittedRelation,
	type ResolvedModel,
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
 * 6, TS 7, or none. It is imported dynamically so PSL-only consumers never load
 * it, and the `@babel/types` imports are type-only, so the emitted `.d.ts`
 * gains no dependency. All positions are Babel's `start`/`end` UTF-16 offsets.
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

interface ModelMapEntry {
	/** The full property node (`Name,` / `Name: Name,` / `Name: Name.relations({...})`). */
	property: t.ObjectProperty;
	kind: "bare" | "relations" | "opaque";
	relationsLiteral?: t.ObjectExpression | undefined;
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

/** A pure text splice: either an insertion (start === end) or a replacement. */
interface Edit {
	start: number;
	end: number;
	text: string;
}

function fail(reason: string): TypeScriptMergeAttempt {
	return { unsupportedReason: reason };
}

/** Leading whitespace of the line containing `pos`. */
function detectIndent(sourceText: string, pos: number): string {
	const lineStart = sourceText.lastIndexOf("\n", pos - 1) + 1;
	const line = sourceText.slice(lineStart, pos);
	const match = /^[ \t]*/.exec(line);
	return match ? match[0]! : "";
}

/** Prepends `prefix` to every non-empty line of `block`. */
function withPrefix(block: string, prefix: string): string {
	return block
		.split("\n")
		.map((line) => (line.length === 0 ? line : prefix + line))
		.join("\n");
}

/**
 * Plans the edits to append one or more new properties to the end of an
 * object literal, matching its existing entries' indentation and trailing-
 * comma style (detected from the last existing property, or from the
 * literal's own indentation plus one level when it's currently empty).
 *
 * `newProps` are rendered property text *without* a leading indent and
 * *without* a trailing comma — this function adds both.
 */
function planObjectLiteralAppend(
	sourceText: string,
	literal: t.ObjectExpression,
	newProps: string[],
): Edit[] {
	const edits: Edit[] = [];
	const closeBracePos = end(literal) - 1;
	const props = literal.properties;

	if (props.length > 0) {
		const last = props[props.length - 1]!;
		const gap = sourceText.slice(end(last), closeBracePos);
		if (!/^\s*,/.test(gap)) {
			// Existing last entry has no trailing comma — add one so the new
			// entries splice in as valid syntax rather than a missing separator.
			edits.push({ start: end(last), end: end(last), text: "," });
		}
	}

	// Whether the object literal's own braces sit on one source line (e.g. a
	// hand-written `{ Manufacturer }`). `detectIndent`, below, only measures a
	// line's *leading* whitespace — correct for a normal multi-line literal,
	// where each property starts at its line's beginning, but not a usable
	// indent for a property that starts mid-line. New content here is always
	// multi-line (a rendered `.relations({...})` call spans several lines), so
	// gluing it onto a single-line literal with no line break at all would
	// produce syntactically valid but unreadable, effectively-corrupted-looking
	// output — normalize to multi-line instead, the way a human editing this
	// by hand would.
	const literalStartLine = sourceText.lastIndexOf("\n", start(literal));
	const closeBraceLine = sourceText.lastIndexOf("\n", closeBracePos - 1);
	const isSingleLine = literalStartLine === closeBraceLine;

	if (isSingleLine) {
		const baseIndent = detectIndent(sourceText, start(literal));
		const childPrefix = `${baseIndent}  `;
		const insertText =
			"\n" +
			newProps.map((prop) => `${withPrefix(prop, childPrefix)},\n`).join("") +
			baseIndent;
		edits.push({ start: closeBracePos, end: closeBracePos, text: insertText });
		return edits;
	}

	// Multi-line literal: match the last existing property's own indent, and
	// insert at the start of the closing brace's own line (it sits alone on
	// that line for every shape this generator recognizes) so the brace's
	// pre-existing indentation stays intact after our inserted lines, rather
	// than being swallowed into the first inserted line's prefix.
	const prefix =
		props.length > 0
			? detectIndent(sourceText, start(props[props.length - 1]!))
			: `${detectIndent(sourceText, start(literal))}  `;
	const lineStart = closeBraceLine + 1;
	const insertText = newProps.map((prop) => `${withPrefix(prop, prefix)},\n`).join("");
	edits.push({ start: lineStart, end: lineStart, text: insertText });
	return edits;
}

/** Applies non-overlapping edits (descending by start) to `sourceText`. */
function applyEdits(sourceText: string, edits: Edit[]): string {
	const sorted = [...edits].sort((a, b) => b.start - a.start);
	let result = sourceText;
	for (const edit of sorted) {
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	}
	return result;
}

/**
 * Finds `const <name> = model("...", {...})<.sql(...)><.attributes(...)>` at
 * the top level of the factory's block, unwrapping any `.sql(...)` /
 * `.attributes(...)` chain to confirm the declaration bottoms out in a
 * `model(...)` call.
 */
function findModelConst(
	block: t.BlockStatement | t.Program,
	name: string,
): t.VariableDeclaration | undefined {
	for (const node of block.body) {
		// A module-level model may be exported: `export const User = model(...)`.
		const statement = node.type === "ExportNamedDeclaration" ? node.declaration : node;
		if (statement?.type !== "VariableDeclaration") continue;
		if (statement.declarations.length !== 1) continue;
		const decl = statement.declarations[0]!;
		if (decl.id.type !== "Identifier" || decl.id.name !== name) continue;
		if (!decl.init) continue;

		let expr: t.Expression = decl.init;
		// Unwrap `.sql(...)` / `.attributes(...)` — the only stages that can
		// chain onto a bare model token in the new single-const shape.
		for (;;) {
			if (expr.type !== "CallExpression" || expr.callee.type !== "MemberExpression") break;
			const methodName = memberName(expr.callee);
			if (methodName !== "sql" && methodName !== "attributes") break;
			expr = expr.callee.object;
		}
		if (expr.type === "CallExpression" && expr.callee.type === "Identifier" && expr.callee.name === "model") {
			return statement;
		}
	}
	return undefined;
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

export async function mergeTypeScriptContract(opts: {
	existingSource: string;
	/** Everything generateContractTypeScript needs to render new models/relations. */
	generatorOptions: GenerateContractOptions;
}): Promise<TypeScriptMergeAttempt> {
	const { parse } = await import("@babel/parser");
	const { existingSource, generatorOptions } = opts;

	let file: t.File;
	try {
		file = parse(existingSource, {
			sourceType: "module",
			plugins: ["typescript"],
			// Keep `( ... )` as its own node, so `return ({...})` is refused like
			// any other non-literal rather than silently unwrapped.
			createParenthesizedExpressions: true,
			attachComment: false,
		});
	} catch (error) {
		return fail(`the existing contract could not be parsed: ${(error as Error).message}`);
	}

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
		return fail("no defineContract(...) call was found in the existing contract");
	}
	if (calls.length > 1) {
		return fail(
			`found ${calls.length} defineContract(...) calls in the existing contract — expected exactly one`,
		);
	}
	const call = calls[0]!;

	// 2. Second argument is an arrow function with a block body.
	if (call.arguments.length < 2) {
		return fail(
			"defineContract(...)'s second argument (the factory function) is missing",
		);
	}
	const factory = call.arguments[1]!;
	if (factory.type !== "ArrowFunctionExpression") {
		return fail(
			"defineContract(...)'s second argument is not an arrow function",
		);
	}
	if (factory.body.type !== "BlockStatement") {
		return fail(
			"defineContract(...)'s factory function does not have a block body ({ ... }) — implicit-return arrow functions are not supported",
		);
	}
	const block = factory.body;

	// 3. Last statement is `return { ..., models: {...} }`.
	const statements = block.body;
	if (statements.length === 0) {
		return fail("defineContract(...)'s factory function body is empty");
	}
	const lastStatement = statements[statements.length - 1]!;
	if (lastStatement.type !== "ReturnStatement" || !lastStatement.argument) {
		return fail(
			"the last statement in defineContract(...)'s factory is not a `return` of an object literal",
		);
	}
	const returnExpr = lastStatement.argument;
	if (returnExpr.type !== "ObjectExpression") {
		return fail("defineContract(...)'s factory does not return an object literal");
	}
	const modelsProp = returnExpr.properties.find(
		(p): p is t.ObjectProperty =>
			p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier" && p.key.name === "models",
	);
	if (!modelsProp) {
		return fail("the returned object literal has no `models` property");
	}
	if (modelsProp.shorthand || modelsProp.value.type !== "ObjectExpression") {
		return fail(
			"the `models` property is not an object literal (a spread, a variable reference and computed keys are not supported)",
		);
	}
	const modelsObject = modelsProp.value;

	// 4. Recognize every property in the `models` object literal.
	const entries = new Map<string, ModelMapEntry>();
	for (const prop of modelsObject.properties) {
		if (prop.type === "ObjectProperty") {
			if (prop.computed || prop.key.type !== "Identifier") {
				const keyText = existingSource.slice(start(prop.key), end(prop.key));
				return fail(
					`the "models" map has a property with a non-identifier key (${prop.computed ? `[${keyText}]` : keyText}), which cannot be safely resolved to a model name`,
				);
			}
			const propName = prop.key.name;
			const init = prop.value;
			if (prop.shorthand || (init.type === "Identifier" && init.name === propName)) {
				entries.set(propName, { property: prop, kind: "bare" });
				continue;
			}
			const relationsLiteral = matchRelationsCall(init, propName);
			if (relationsLiteral) {
				entries.set(propName, { property: prop, kind: "relations", relationsLiteral });
				continue;
			}
			// A known name with an unrecognized value shape (a spread, a
			// ternary, a call to something other than `.relations`) — leave it
			// alone; only fatal if the missing work needs to modify it (checked
			// below).
			entries.set(propName, { property: prop, kind: "opaque" });
			continue;
		}
		// A spread or any other element we cannot attribute to one model name —
		// we cannot safely tell which models it might already cover, so the
		// whole merge is unsupported rather than risking a duplicate entry.
		return fail(
			`the "models" map contains an entry this merger cannot statically identify by name (${existingSource.slice(start(prop), end(prop))}), so it cannot safely determine which models already exist`,
		);
	}

	// 5. Every entry must trace back to a real `const <Name> = model(...)`
	// declaration at the top level of the factory body — or of the module,
	// where a contract using `entities` (RLS policies, `rlsEnabled`) has to
	// declare its models so the scaffold can reference them.
	for (const name of entries.keys()) {
		if (!findModelConst(block, name) && !findModelConst(file.program, name)) {
			return fail(
				`could not find a top-level "const ${name} = model(...)" declaration backing the "${name}" entry in the models map (unusual binding, destructuring, or re-export are not supported)`,
			);
		}
	}

	// Compute what's missing, using the same resolution `generateContractTypeScript`
	// uses for a fresh file.
	const allModels = resolveModels(generatorOptions);
	const presentNames = entries;
	const missingModels = allModels.filter((m) => !presentNames.has(m.contractName));

	// Back-relations that belong on an EXISTING model's entry, because they
	// point at a model we're about to add.
	const newRelationsForPresent = new Map<string, EmittedRelation[]>();
	for (const model of allModels) {
		if (!presentNames.has(model.contractName)) continue;
		for (const relation of model.relations) {
			if (!missingModels.some((m) => m.contractName === relation.target)) continue;
			const list = newRelationsForPresent.get(model.contractName) ?? [];
			list.push(relation);
			newRelationsForPresent.set(model.contractName, list);
		}
	}

	if (missingModels.length === 0 && newRelationsForPresent.size === 0) {
		// Nothing to do — every model Better Auth needs is already present with
		// every relation it needs. Safe idempotent no-op.
		return { code: existingSource };
	}

	// A present entry that needs a new back-relation but isn't a shape we can
	// safely splice into.
	for (const name of newRelationsForPresent.keys()) {
		const entry = entries.get(name)!;
		if (entry.kind === "opaque") {
			return fail(
				`the "${name}" entry in the models map is not a bare reference or a ".relations({...})" call, and a new back-relation needs to be added to it — this merger will not guess how to splice into an unrecognized shape`,
			);
		}
	}

	const edits: Edit[] = [];

	// --- Bring the helpers the new code uses into the factory's scope: `type`
	// for every new model's columns, `gen` for generated values, and `rel` when
	// a relation is introduced for the first time.
	const neededHelpers: string[] = [];
	if (missingModels.length > 0) neededHelpers.push("type");
	if (usesGenerators(missingModels)) neededHelpers.push("gen");
	if (missingModels.some((m) => m.relations.length > 0) || newRelationsForPresent.size > 0) {
		neededHelpers.push("rel");
	}
	if (neededHelpers.length > 0) {
		const param = factory.params.length === 1 ? factory.params[0]! : undefined;
		// `({ ... } = {})` — the default doesn't change which names are bound.
		const pattern = param?.type === "AssignmentPattern" ? param.left : param;
		if (pattern?.type !== "ObjectPattern") {
			return fail(
				`defineContract(...)'s factory parameter is not a destructured object pattern ({ field, model, ... }), so this merger cannot safely bring ${neededHelpers.join(", ")} into scope for the new code`,
			);
		}
		const bound = new Set(
			pattern.properties.map((el) =>
				el.type === "ObjectProperty" && !el.computed && el.key.type === "Identifier" ? el.key.name : "",
			),
		);
		const toAdd = neededHelpers.filter((name) => !bound.has(name));
		if (toAdd.length > 0) {
			const last = pattern.properties[pattern.properties.length - 1];
			if (last?.type === "RestElement") {
				return fail(
					`defineContract(...)'s factory parameter ends in a rest element (${existingSource.slice(start(last), end(last))}), so ${toAdd.join(", ")} cannot be added after it`,
				);
			}
			if (last) {
				edits.push({ start: end(last), end: end(last), text: `, ${toAdd.join(", ")}` });
			} else {
				// Babel's pattern `end` includes a `: Type` annotation; the brace is before it.
				const closeBrace = existingSource.lastIndexOf("}", (pattern.typeAnnotation?.start ?? end(pattern)) - 1);
				edits.push({ start: closeBrace, end: closeBrace, text: toAdd.join(", ") });
			}
		}
	}

	// --- New model declarations, inserted right before the `return` statement.
	if (missingModels.length > 0) {
		const returnStart = start(lastStatement);
		const lineStart = existingSource.lastIndexOf("\n", returnStart - 1) + 1;
		const prefix = detectIndent(existingSource, returnStart);
		const declarations = missingModels
			.map((model) => `${withPrefix(renderModelDeclaration(model, 0), prefix)}\n\n`)
			.join("");
		edits.push({ start: lineStart, end: lineStart, text: declarations });
	}

	// --- New back-relations spliced into existing present-model entries.
	for (const [name, relations] of newRelationsForPresent) {
		const entry = entries.get(name)!;
		if (entry.kind === "relations") {
			const newProps = relations.map((r) => renderRelationProperty(r, 0).replace(/,$/, ""));
			edits.push(...planObjectLiteralAppend(existingSource, entry.relationsLiteral!, newProps));
			continue;
		}
		// kind === "bare": rewrite `Name,` / `Name: Name,` in place to
		// `Name: Name.relations({...})` — a small, position-bounded
		// replacement of just this one property.
		const prop = entry.property;
		const propPrefix = detectIndent(existingSource, start(prop));
		const innerPrefix = `${propPrefix}  `;
		const body = relations.map((r) => withPrefix(renderRelationProperty(r, 0), innerPrefix)).join("\n");
		const replacement = `${name}: ${name}.relations({\n${body}\n${propPrefix}})`;
		edits.push({
			start: start(prop),
			end: end(prop),
			text: replacement,
		});
	}

	// --- New entries in the `models` map for the newly added models.
	if (missingModels.length > 0) {
		const newEntries = missingModels.map((model) => renderMapEntry(model, 0).replace(/,$/, ""));
		edits.push(...planObjectLiteralAppend(existingSource, modelsObject, newEntries));
	}

	return { code: applyEdits(existingSource, edits) };
}
