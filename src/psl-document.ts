import { BetterAuthError } from "@better-auth/core/error";

/**
 * A reader for the parts of a Prisma 8 schema that merging needs: which blocks
 * a file declares, and where each member starts and ends. It follows Prisma's
 * own token rules (three quote styles, `//` and block comments, members that
 * span or share lines), so a brace in a string or a comment never counts.
 *
 * Offsets index the original text, so an edit can be an insertion that leaves
 * every existing byte alone. Text that does not follow the grammar throws
 * instead of being skipped: a wrong offset would corrupt the user's file.
 */

interface Token {
	kind: "ident" | "string" | "number" | "punctuation";
	text: string;
	start: number;
	end: number;
}

export interface PslAttribute {
	/** Without the `@`: `map`, `relation`, `db.Text`. */
	name: string;
	arguments: { name?: string | undefined; tokens: Token[] }[];
	start: number;
	end: number;
}

export interface PslField {
	kind: "field";
	name: string;
	/** The type as written, without `?` or `[]`: `String`, `auth.User`, `Varchar(12)`. */
	type: string;
	attributes: PslAttribute[];
	start: number;
	typeStart: number;
	/** The end of the type, `?` and `[]` included. */
	typeEnd: number;
	end: number;
}

export type PslMember =
	| PslField
	| ({ kind: "blockAttribute" } & PslAttribute)
	| { kind: "inclusion"; name: string; start: number; end: number }
	| { kind: "enumMember"; name: string; value?: string | undefined; start: number; end: number };

export interface PslBlock {
	keyword: string;
	/** `model mixin Name { … }` rather than `model Name { … }`. */
	mixin: boolean;
	/** Empty for `types` and `capabilities`, which have no name. */
	name: string;
	/** The enclosing `namespace`, when there is one. */
	namespace?: string | undefined;
	/** Empty for blocks other than `model` and `enum`, which merging never edits. */
	members: PslMember[];
	start: number;
	/** The offset just past `{`. */
	bodyStart: number;
}

const IDENTIFIER = /[\p{L}_][\p{L}_0-9-]*/uy;
const NUMBER = /[-+]?\d+(?:\.\d+)?/y;

function syntaxError(source: string, offset: number, message: string): BetterAuthError {
	const line = source.slice(0, offset).split(/\r\n|\r|\n/).length;
	return new BetterAuthError(
		`[prisma8] Cannot read the existing Prisma schema (line ${line}): ${message}. Fix it, then re-run generate. The file was left unchanged.`,
	);
}

function matchAt(pattern: RegExp, source: string, offset: number): string | undefined {
	pattern.lastIndex = offset;
	return pattern.exec(source)?.[0];
}

function stringEnd(source: string, start: number): number {
	const quote = source[start];
	for (let i = start + 1; i < source.length; i++) {
		const char = source[i];
		if (char === "\\") i++;
		else if (char === quote) return i + 1;
		else if (quote !== "`" && (char === "\n" || char === "\r")) break;
	}
	throw syntaxError(source, start, "unterminated string");
}

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let offset = 0;
	while (offset < source.length) {
		const char = source[offset]!;
		if (/[\s\uFEFF]/.test(char)) {
			offset++;
			continue;
		}
		if (source.startsWith("//", offset)) {
			while (offset < source.length && !/[\r\n]/.test(source[offset]!)) offset++;
			continue;
		}
		if (source.startsWith("/*", offset)) {
			const close = source.indexOf("*/", offset + 2);
			if (close === -1) throw syntaxError(source, offset, "unterminated comment");
			offset = close + 2;
			continue;
		}
		const start = offset;
		let kind: Token["kind"] = "punctuation";
		const word = matchAt(IDENTIFIER, source, start);
		const number = word === undefined ? matchAt(NUMBER, source, start) : undefined;
		if (word !== undefined) {
			kind = "ident";
			offset += word.length;
		} else if (number !== undefined) {
			kind = "number";
			offset += number.length;
		} else if (char === '"' || char === "'" || char === "`") {
			kind = "string";
			offset = stringEnd(source, start);
		} else {
			offset += source.startsWith("@@", start) ? 2 : 1;
		}
		tokens.push({ kind, text: source.slice(start, offset), start, end: offset });
	}
	return tokens;
}

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

class Reader {
	#position = 0;
	readonly #source: string;
	readonly #tokens: Token[];

	constructor(source: string) {
		this.#source = source;
		this.#tokens = tokenize(source);
	}

	peek(ahead = 0): Token | undefined {
		return this.#tokens[this.#position + ahead];
	}

	at(text: string, ahead = 0): boolean {
		const token = this.peek(ahead);
		return token?.kind === "punctuation" && token.text === text;
	}

	fail(expected: string): never {
		const token = this.peek();
		throw syntaxError(
			this.#source,
			token?.start ?? this.#source.length,
			`expected ${expected}, found ${token ? JSON.stringify(token.text) : "the end of the file"}`,
		);
	}

	next(expected: string, matches: (token: Token) => boolean): Token {
		const token = this.peek();
		if (!token || !matches(token)) this.fail(expected);
		this.#position++;
		return token;
	}

	ident(expected: string): Token {
		return this.next(expected, (token) => token.kind === "ident");
	}

	punctuation(text: string): Token {
		return this.next(JSON.stringify(text), (token) => token.kind === "punctuation" && token.text === text);
	}

	/** `Name`, `namespace.Name` or `space:namespace.Name`. */
	qualifiedName(expected: string): { name: string; end: number } {
		let token = this.ident(expected);
		let name = token.text;
		while (this.at(".") || this.at(":")) {
			name += this.next("a separator", () => true).text;
			token = this.ident("a name");
			name += token.text;
		}
		return { name, end: token.end };
	}

	/** The tokens inside the bracket pair that opens here, and where it ends. */
	balanced(): { tokens: Token[]; end: number } {
		const tokens: Token[] = [];
		const expected: string[] = [];
		for (;;) {
			const token = this.next(expected.at(-1) ?? "a bracket", () => true);
			if (token.kind === "punctuation") {
				if (CLOSERS[token.text]) expected.push(CLOSERS[token.text]!);
				else if (Object.values(CLOSERS).includes(token.text)) {
					if (expected.pop() !== token.text) {
						throw syntaxError(this.#source, token.start, `unexpected "${token.text}"`);
					}
					if (expected.length === 0) return { tokens: tokens.slice(1), end: token.end };
				}
			}
			tokens.push(token);
		}
	}

	attribute(): PslAttribute {
		const { start } = this.next("an attribute", () => true);
		const { name, end } = this.qualifiedName("an attribute name");
		if (!this.at("(")) return { name, arguments: [], start, end };
		const list = this.balanced();
		return { name, arguments: splitArguments(list.tokens), start, end: list.end };
	}

	attributes(): PslAttribute[] {
		const attributes: PslAttribute[] = [];
		while (this.at("@")) attributes.push(this.attribute());
		return attributes;
	}

	member(keyword: string): PslMember {
		if (this.at("@@")) return { kind: "blockAttribute", ...this.attribute() };
		if (this.at("+")) {
			const { start } = this.punctuation("+");
			const { name, end } = this.qualifiedName("a mixin name");
			return { kind: "inclusion", name, start, end };
		}
		const name = this.ident("a field, an attribute or \"}\"");
		return keyword === "enum" ? this.enumMember(name) : this.field(name);
	}

	field(name: Token): PslField {
		const typeStart = this.peek()?.start ?? name.end;
		let { end } = this.qualifiedName(`a type for "${name.text}"`);
		if (this.at("(")) end = this.balanced().end;
		const type = this.#source.slice(typeStart, end);
		while (this.at("?") || this.at("[")) {
			end = this.at("[") ? this.balanced().end : this.punctuation("?").end;
		}
		const attributes = this.attributes();
		return {
			kind: "field",
			name: name.text,
			type,
			attributes,
			start: name.start,
			typeStart,
			typeEnd: end,
			end: attributes.at(-1)?.end ?? end,
		};
	}

	enumMember(name: Token): PslMember {
		let end = name.end;
		let value: string | undefined;
		if (this.at("=")) {
			this.punctuation("=");
			const token = this.next("a value", (t) => t.kind !== "punctuation");
			end = token.end;
			if (token.kind === "string") value = unquote(token.text);
		}
		end = this.attributes().at(-1)?.end ?? end;
		return { kind: "enumMember", name: name.text, value, start: name.start, end };
	}

	block(namespace: string | undefined): PslBlock {
		const keyword = this.ident("a block");
		let mixin = false;
		let name = "";
		if (this.peek()?.kind === "ident") {
			mixin = this.peek()!.text === "mixin" && this.peek(1)?.kind === "ident";
			if (mixin) this.ident("mixin");
			name = this.ident("a name").text;
		}
		if (!this.at("{")) this.fail('"{"');
		const block: PslBlock = {
			keyword: keyword.text,
			mixin,
			name,
			namespace,
			members: [],
			start: keyword.start,
			bodyStart: this.peek()!.end,
		};
		if (keyword.text === "model" || keyword.text === "enum") {
			this.punctuation("{");
			while (!this.at("}")) block.members.push(this.member(keyword.text));
			this.punctuation("}");
		} else {
			this.balanced();
		}
		return block;
	}

	document(): PslBlock[] {
		const blocks: PslBlock[] = [];
		while (this.peek()) {
			if (this.peek()!.text === "namespace" && this.peek(1)?.kind === "ident") {
				this.ident("namespace");
				const namespace = this.ident("a namespace name").text;
				this.punctuation("{");
				while (!this.at("}")) blocks.push(this.block(namespace));
				this.punctuation("}");
			} else {
				blocks.push(this.block(undefined));
			}
		}
		return blocks;
	}
}

function splitArguments(tokens: Token[]): PslAttribute["arguments"] {
	const groups: Token[][] = [[]];
	let depth = 0;
	for (const token of tokens) {
		if (token.kind === "punctuation") {
			if (CLOSERS[token.text]) depth++;
			else if (Object.values(CLOSERS).includes(token.text)) depth--;
			else if (token.text === "," && depth === 0) {
				groups.push([]);
				continue;
			}
		}
		groups.at(-1)!.push(token);
	}
	return groups
		.filter((group) => group.length > 0)
		.map((group) =>
			group[0]!.kind === "ident" && group[1]?.text === ":"
				? { name: group[0]!.text, tokens: group.slice(2) }
				: { tokens: group },
		);
}

function unquote(literal: string): string {
	return literal.slice(1, -1).replace(/\\([\s\S])/g, "$1");
}

export function parsePslBlocks(source: string): PslBlock[] {
	return new Reader(source).document();
}

/** A string argument, by its name or as the first positional one. */
export function stringArgument(attribute: PslAttribute, name: string): string | undefined {
	const argument =
		attribute.arguments.find((candidate) => candidate.name === name) ??
		attribute.arguments.find((candidate) => candidate.name === undefined);
	const token = argument?.tokens.length === 1 ? argument.tokens[0] : undefined;
	return token?.kind === "string" ? unquote(token.text) : undefined;
}

/** The column a field is stored in: its `@map` name, or its own. */
export function columnOf(field: PslField): string {
	const map = field.attributes.find((attribute) => attribute.name === "map");
	return (map && stringArgument(map, "name")) ?? field.name;
}
