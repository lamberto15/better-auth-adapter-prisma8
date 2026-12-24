import { BetterAuthError } from "@better-auth/core/error";
import {
	columnOf,
	parsePslBlocks,
	type PslAttribute,
	type PslBlock,
	type PslField,
	type PslMember,
	stringArgument,
} from "./psl-document";
import {
	type EmittedField,
	type EmittedIndex,
	type EmittedRelation,
	renderFields,
	renderIndex,
	renderModels,
	renderRelation,
	type ResolvedModel,
} from "./schema-generator";

type EnumBlock = NonNullable<EmittedField["enum"]>;

/** A model as it will be after the merge: what the file has, plus what is added. */
interface Target {
	model: ResolvedModel;
	/** Absent for a model the file does not declare yet. */
	block?: PslBlock | undefined;
	/** The block's own fields and those its mixins provide. */
	present: PslField[];
	attributes: PslAttribute[];
	/** Why inserting into this block could be wrong, if it could. */
	unreadable?: string | undefined;
	added: EmittedField[];
	addedBackRelations: EmittedField[];
	addedIndexes: EmittedIndex[];
}

interface Problem {
	where: string;
	reason: string;
	lines: string[];
}

/** An enum's or a model's members, with its mixins' members in place of each `+Name`. */
function expandMembers(
	block: PslBlock,
	blocks: PslBlock[],
): { members: PslMember[]; unresolved: string[] } {
	const members: PslMember[] = [];
	const unresolved: string[] = [];
	for (const member of block.members) {
		if (member.kind !== "inclusion") {
			members.push(member);
			continue;
		}
		const [name, namespace] = member.name.split(".").reverse();
		const candidates = blocks.filter(
			(b) => b.mixin && b.keyword === block.keyword && b.name === name,
		);
		const mixin =
			candidates.find((b) => b.namespace === (namespace ?? block.namespace)) ??
			(namespace === undefined ? candidates.find((b) => b.namespace === undefined) : undefined);
		if (mixin) members.push(...mixin.members);
		else unresolved.push(member.name);
	}
	return { members, unresolved };
}

/**
 * Adds what Better Auth needs to an existing Prisma schema and returns the
 * whole new file, or `""` when nothing is missing: absent models and enums at
 * the end, and absent fields, relations and indexes inside the model blocks
 * the file already has. It only ever inserts, so every existing byte stays.
 *
 * The user owns what is already there. A field that exists under the same name
 * or the same column is never rewritten, and a relation or an index is added
 * only along with a field that is itself new, so one the user removed on
 * purpose does not come back.
 *
 * Throws, naming exactly what to write by hand, when an insertion could be
 * wrong (see each `problems.push`). `capabilities` blocks are never touched.
 */
export function mergePslContract(input: {
	source: string;
	/** For error messages. */
	path: string;
	models: ResolvedModel[];
	namespace?: string | undefined;
}): string {
	const { source, path, models } = input;
	const namespace = input.namespace ?? "public";
	const blocks = parsePslBlocks(source);
	const problems: Problem[] = [];

	const targets = new Map<string, Target>();
	for (const model of models) {
		const [block, duplicate] = blocks.filter(
			(b) =>
				b.keyword === "model" &&
				!b.mixin &&
				b.name === model.contractName &&
				(b.namespace ?? "public") === namespace,
		);
		const { members, unresolved } = block
			? expandMembers(block, blocks)
			: { members: [], unresolved: [] };
		const attributes = members.filter((member) => member.kind === "blockAttribute");
		targets.set(model.contractName, {
			model,
			block,
			present: members.filter((member) => member.kind === "field"),
			attributes,
			unreadable: duplicate
				? "the file declares this model twice"
				: unresolved.length > 0
					? `this file does not declare its mixin ${unresolved.map((name) => `+${name}`).join(", ")}, which may already provide these`
					: attributes.some((attribute) => attribute.name === "base")
						? "it is a variant, so its @@base model may already provide these"
						: undefined,
			added: [],
			addedBackRelations: [],
			addedIndexes: [],
		});
	}

	const presentField = (target: Target | undefined, column: string) =>
		target?.present.find((field) => columnOf(field) === column) ??
		target?.present.find((field) => field.name === column);
	const nameFor = (target: Target | undefined, column: string) =>
		presentField(target, column)?.name ?? column;
	/** The fields of `target` that relate it to the model `name`. */
	const relationsTo = (target: Target, name: string) =>
		target.present.filter(
			(field) => field.type === name || field.type === `${namespace}.${name}`,
		);

	// Scalars first: a relation can point at a field added to another model.
	const addedEnums: EnumBlock[] = [];
	for (const target of targets.values()) {
		for (const field of target.model.fields) {
			if (field.relation) continue;
			const present = presentField(target, field.name);
			if (present) {
				if (models.some((model) => relationsTo(target, model.contractName).includes(present))) {
					problems.push({
						where: `model ${target.model.contractName}`,
						reason: `${present.name} is a relation, but Better Auth stores a value in a field of that name. Rename the relation, or rename Better Auth's field with its fieldName option. The field it needs is`,
						lines: renderFields([field], ""),
					});
				}
				continue;
			}
			target.added.push(field.enum ? withEnum(field, field.enum) : { ...field });
		}
		if (!target.block) continue;
		for (const field of target.added) {
			if (!field.needsValue) continue;
			// Prisma's own migration fills such a column with a placeholder, such as 0.
			const note =
				"required without a default: check the value existing rows get when this is migrated";
			field.note = field.note ? `${field.note}; ${note}` : note;
		}
		const primaryKey =
			target.attributes.some((attribute) => attribute.name === "id") ||
			target.present.some((field) => field.attributes.some((a) => a.name === "id"));
		if (primaryKey && target.added.some((field) => field.name === "id")) {
			target.unreadable ??=
				"it has another primary key, and Better Auth needs the key to be a field named id";
		}
	}

	/** Uses the file's own enum when it has every value, or adds a new one. */
	function withEnum(field: EmittedField, needed: EnumBlock): EmittedField {
		const existing =
			blocks.find((b) => !b.mixin && b.name === needed.name && b.namespace === namespace) ??
			blocks.find((b) => !b.mixin && b.name === needed.name && b.namespace === undefined);
		if (!existing) {
			addedEnums.push(needed);
			return { ...field };
		}
		const names = new Map<string, string>();
		for (const member of expandMembers(existing, blocks).members) {
			if (member.kind === "enumMember" && member.value !== undefined) {
				names.set(member.value, member.name);
			}
		}
		const missing = needed.members.filter(([, value]) => !names.has(value));
		if (existing.keyword !== "enum" || missing.length > 0) {
			problems.push({
				where: `${existing.keyword} ${needed.name}`,
				reason:
					existing.keyword === "enum"
						? "it has the name of an enum Better Auth needs, but not all of its values"
						: "Better Auth needs an enum with this name; rename the existing block",
				lines: missing.map(([name, value]) => `${name} = ${JSON.stringify(value)}`),
			});
		}
		// The default is written with a member's name, which is the user's choice.
		return {
			...field,
			attributes: field.attributes.map((attribute) => {
				const member = names.get(String(needed.defaultValue));
				return attribute.startsWith("@default(") && member ? `@default(${member})` : attribute;
			}),
		};
	}

	const uniqueName = (target: Target, candidates: string[]): string => {
		const taken = new Set(
			[...target.present, ...target.added, ...target.addedBackRelations].map((f) => f.name),
		);
		for (let i = 2; ; i++) {
			const name = candidates.shift();
			if (name === undefined) throw new Error("unreachable: candidates always end in a number");
			if (!taken.has(name)) return name;
			if (candidates.length === 0) candidates.push(`${name.replace(/_\d+$/, "")}_${i}`);
		}
	};

	for (const target of targets.values()) {
		const newColumns = new Set(target.added.map((field) => field.name));
		for (const field of target.model.fields) {
			if (!field.relation || !newColumns.has(field.relation.column)) continue;
			const other = targets.get(field.relation.to)!;
			const backRelation = other.model.backRelations.find((b) => b.relation === field.relation)!;

			const forward = relationsTo(target, field.relation.to);
			const backward = relationsTo(other, target.model.contractName);
			const relation: EmittedRelation = {
				...field.relation,
				targetColumn: nameFor(other, field.relation.targetColumn),
				name:
					field.relation.name ??
					(forward.length + backward.length > 0
						? `${field.relation.from}_${field.relation.column}`
						: undefined),
			};
			// A back-relation with no name matches any relation from this model, so
			// a second one makes it ambiguous, and naming it means editing it.
			const unnamed = backward.find((candidate) => !isNamedOrOwning(candidate));
			const owning = forward.find((candidate) => relationArgument(candidate, "fields"));
			if (unnamed && owning) {
				const name = JSON.stringify(`${target.model.contractName}_${owning.name}`);
				problems.push({
					where: `model ${other.model.contractName}`,
					reason: `${unnamed.name} has no relation name, which becomes ambiguous once ${target.model.contractName} has a second relation to ${other.model.contractName}. Add the same name to both sides`,
					lines: [
						`${other.model.contractName}.${unnamed.name}: @relation(${name})`,
						`${target.model.contractName}.${owning.name}: @relation(${name}, …) before its other arguments`,
					],
				});
			}

			// A foreign key has to have the type of the column it references, which
			// in the user's own model may not be the one generated here.
			const referenced = presentField(other, field.relation.targetColumn);
			const scalar = target.added.find((f) => f.name === relation.column)!;
			if (referenced) scalar.type = `${referenced.type}${scalar.type.endsWith("?") ? "?" : ""}`;

			target.added.push({
				...field,
				name: uniqueName(target, [field.name, `${field.name}Ref`]),
				attributes: [renderRelation(relation)],
			});
			other.addedBackRelations.push({
				...backRelation,
				name: uniqueName(other, [backRelation.name, `${backRelation.name}_${relation.column}`]),
				attributes: relation.name ? [`@relation(${JSON.stringify(relation.name)})`] : [],
			});
		}
		target.addedIndexes = target.model.indexes
			.filter((index) => index.columns.some((column) => newColumns.has(column)))
			.map((index) => ({
				...index,
				columns: index.columns.map((column) => nameFor(target, column)),
			}));
	}

	const insertions: { offset: number; text: string }[] = [];
	const newline = /\r\n|\n|\r/.exec(source)?.[0] ?? "\n";
	for (const target of targets.values()) {
		if (!target.block) continue;
		const fields = [...target.added, ...target.addedBackRelations];
		if (fields.length === 0) continue;
		const indexes = target.addedIndexes.map(renderIndex);
		if (target.unreadable) {
			problems.push({
				where: `model ${target.model.contractName}`,
				reason: target.unreadable,
				lines: [...renderFields(fields, ""), ...indexes],
			});
			continue;
		}
		insertions.push(...insertionsFor(source, target.block, blocks, fields, indexes, newline));
	}

	if (problems.length > 0) {
		throw new BetterAuthError(
			[
				`[prisma8] ${path} needs changes for Better Auth that generate cannot make safely, so the file was left unchanged. Make these by hand, then re-run generate to add the rest:`,
				...problems.map(({ where, reason, lines }) =>
					[`${where}: ${reason}`, ...lines.map((line) => `  ${line}`)].join("\n"),
				),
			].join("\n\n"),
		);
	}

	const missing = [...targets.values()].flatMap(({ block, model, ...target }): ResolvedModel[] =>
		block
			? []
			: [
					{
						...model,
						fields: target.added,
						backRelations: target.addedBackRelations,
						indexes: target.addedIndexes,
					},
				],
	);
	if (missing.length === 0 && addedEnums.length === 0 && insertions.length === 0) return "";

	let merged = "";
	let copied = 0;
	for (const { offset, text } of insertions.sort((a, b) => a.offset - b.offset)) {
		merged += source.slice(copied, offset) + text;
		copied = offset;
	}
	merged += source.slice(copied);
	if (missing.length === 0 && addedEnums.length === 0) return merged;

	const appended = [
		"// Added by better-auth-adapter-prisma8 via `npx auth generate`.",
		"",
		renderModels(missing, input.namespace, addedEnums),
		"",
	].join("\n");
	const gap = /(\r\n|\n|\r)[ \t]*\1$/.test(merged) ? "" : /[\r\n]$/.test(merged) ? "\n" : "\n\n";
	return merged + (gap + appended).replace(/\n/g, newline);
}

function relationArgument(field: PslField, name: string): boolean {
	return field.attributes.some(
		(attribute) =>
			attribute.name === "relation" && attribute.arguments.some((a) => a.name === name),
	);
}

/** Whether a relation field holds the foreign key itself, or names the relation it is the back of. */
function isNamedOrOwning(field: PslField): boolean {
	return (
		relationArgument(field, "fields") ||
		field.attributes.some(
			(attribute) =>
				attribute.name === "relation" && stringArgument(attribute, "name") !== undefined,
		)
	);
}

/** Where, and how, new lines go into an existing model block. */
function insertionsFor(
	source: string,
	block: PslBlock,
	blocks: PslBlock[],
	fields: EmittedField[],
	indexes: string[],
	newline: string,
): { offset: number; text: string }[] {
	/** The whitespace before `offset`, when nothing else precedes it on its line. */
	const indentAt = (offset: number) => /(?:^|[\r\n])([ \t]*)$/.exec(lineBefore(source, offset))?.[1];
	const blockIndent = /^[ \t]*/.exec(lineBefore(source, block.start).replace(/^[\r\n]/, ""))![0];
	const memberIndent = (of: PslBlock) => {
		for (const member of [...of.members].reverse()) {
			const indent = indentAt(member.start);
			if (indent !== undefined) return indent;
		}
		return undefined;
	};
	// A block with no line of its own to copy takes the step another block uses,
	// one beside it if possible.
	const step = [...blocks.filter((other) => other.namespace === block.namespace), ...blocks]
		.map((other) => ({ outer: indentAt(other.start), inner: memberIndent(other) }))
		.find(({ outer, inner }) => outer !== undefined && inner?.startsWith(outer) && inner !== outer);
	const indent =
		memberIndent(block) ?? blockIndent + (step ? step.inner!.slice(step.outer!.length) : "  ");

	/** Puts `lines` on lines of their own right after the member that ends at `end`. */
	const insertAfter = (end: number, lines: string[]) => {
		const rest = /^(?:[ \t]|\/\*(?:(?!\*\/)[^\r\n])*\*\/)*(?:\/\/[^\r\n]*)?(?=[\r\n]|$)/.exec(
			source.slice(end),
		);
		return rest
			? { offset: end + rest[0].length, text: newline + lines.join(newline) }
			: { offset: end, text: newline + lines.join(newline) + newline + blockIndent };
	};

	const lastField = block.members.filter((member) => member.kind !== "blockAttribute").at(-1);
	const lastAttribute = block.members.filter((member) => member.kind === "blockAttribute").at(-1);
	const lines = renderFields(
		fields,
		indent,
		lastField?.kind === "field"
			? {
					name: source.slice(lastField.start, lastField.typeStart).replace(/[ \t]$/, "").length,
					type: lastField.typeEnd - lastField.typeStart,
				}
			: undefined,
	);
	const indexLines = indexes.map((index) => indent + index);
	const fieldsEnd = lastField?.end ?? block.bodyStart;
	if (indexLines.length === 0) return [insertAfter(fieldsEnd, lines)];
	if (lastAttribute && lastAttribute.start > fieldsEnd) {
		return [insertAfter(fieldsEnd, lines), insertAfter(lastAttribute.end, indexLines)];
	}
	return [insertAfter(fieldsEnd, [...lines, "", ...indexLines])];
}

/** The text from the start of the line `offset` is on up to it, with that line's break. */
function lineBefore(source: string, offset: number): string {
	let start = offset;
	while (start > 0 && !/[\r\n]/.test(source[start - 1]!)) start--;
	return source.slice(Math.max(0, start - 1), offset);
}
