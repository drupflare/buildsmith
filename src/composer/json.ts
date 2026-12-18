import { BuildsmithError } from '../core/errors';

/** A parsed document and the repairs that made it parse, one line each, with line numbers. */
export interface LooseJson {
	value: unknown;
	repairs: string[];
}

interface Span {
	kind: 'code' | 'string' | 'comment';
	start: number;
	end: number;
}

/**
 * Parses JSON as written. When it does not parse, repairs the obvious typos and parses again:
 * strips a UTF-8 byte order mark, `//`, `#` and `/* *\/` comments, trailing commas before `}` or
 * `]`, single-quoted strings, and bare object keys. Each repair is one line naming its line number.
 * Never evaluates code. Line numbers in the repairs and in the error match the input, since no
 * repair removes a newline. Throws `UnsupportedFeature` naming `label` and the line and column of
 * the first character the grammar rejects, counted in the repaired text.
 */
export function readJsonLoose(text: string, label: string): LooseJson {
	if (parses(text)) return { value: JSON.parse(text), repairs: [] };
	const repairs: string[] = [];
	let source = text;
	for (const pass of [
		stripBom,
		stripComments,
		stripTrailingCommas,
		quoteSingleQuotes,
		quoteBareKeys
	]) {
		source = pass(source, repairs);
	}
	try {
		return { value: JSON.parse(source), repairs };
	} catch (cause) {
		const at = syntaxErrorAt(source);
		const place = at === undefined ? '' : ` at line ${lineAndColumn(source, at)}`;
		const what = at === undefined || at === source.length ? 'end of input' : `"${source[at]}"`;
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${label} is not valid JSON even after repair: unexpected ${what}${place}`,
			{
				stage: 'resolve',
				remedy: 'fix the JSON syntax in that file',
				cause
			}
		);
	}
}

function parses(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

function stripBom(text: string, repairs: string[]): string {
	if (!text.startsWith('\uFEFF')) return text;
	repairs.push('line 1: removed the UTF-8 byte order mark');
	return text.slice(1);
}

function stripComments(text: string, repairs: string[]): string {
	let out = '';
	for (const span of spans(text)) {
		const part = text.slice(span.start, span.end);
		if (span.kind !== 'comment') {
			out += part;
			continue;
		}
		repairs.push(`line ${lineOf(text, span.start)}: removed a comment`);
		out += part.replace(/[^\n]/g, '');
	}
	return out;
}

function stripTrailingCommas(text: string, repairs: string[]): string {
	const drop = new Set<number>();
	for (const span of spans(text)) {
		if (span.kind !== 'code') continue;
		const code = text.slice(span.start, span.end);
		for (const match of code.matchAll(/,(\s*)(?=[}\]])/g)) {
			const at = span.start + match.index;
			drop.add(at);
			repairs.push(
				`line ${lineOf(text, at)}: removed a trailing comma before ${text[at + 1 + match[1]!.length]}`
			);
		}
	}
	return text
		.split('')
		.filter((_, index) => !drop.has(index))
		.join('');
}

function quoteSingleQuotes(text: string, repairs: string[]): string {
	let out = '';
	let last = 0;
	for (const span of spans(text)) {
		if (span.kind !== 'string' || text[span.start] !== "'") continue;
		const body = text.slice(span.start + 1, span.end - 1);
		out += text.slice(last, span.start) + `"${convertSingleQuoted(body)}"`;
		last = span.end;
		repairs.push(
			`line ${lineOf(text, span.start)}: converted a single-quoted string to double quotes`
		);
	}
	return out + text.slice(last);
}

function quoteBareKeys(text: string, repairs: string[]): string {
	const edits: { at: number; length: number; key: string }[] = [];
	for (const span of spans(text)) {
		if (span.kind !== 'code') continue;
		const code = text.slice(span.start, span.end);
		for (const match of code.matchAll(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g)) {
			const key = match[2]!;
			const at = span.start + match.index + match[1]!.length;
			edits.push({ at, length: key.length, key });
		}
	}
	let out = '';
	let last = 0;
	for (const edit of edits) {
		out += text.slice(last, edit.at) + `"${edit.key}"`;
		last = edit.at + edit.length;
		repairs.push(`line ${lineOf(text, edit.at)}: quoted the bare key ${edit.key}`);
	}
	return out + text.slice(last);
}

/** Splits text into code, string and comment spans. Strings are single or double quoted and may hold `//`, `#` or `,}`. */
function spans(text: string): Span[] {
	const out: Span[] = [];
	let codeStart = 0;
	let i = 0;
	const closeCode = (end: number) => {
		if (end > codeStart) out.push({ kind: 'code', start: codeStart, end });
	};
	while (i < text.length) {
		const ch = text[i];
		if (ch === '"' || ch === "'") {
			closeCode(i);
			let j = i + 1;
			while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
			const end = Math.min(j + 1, text.length);
			out.push({ kind: 'string', start: i, end });
			i = codeStart = end;
		} else if (ch === '#' || (ch === '/' && text[i + 1] === '/')) {
			closeCode(i);
			const newline = text.indexOf('\n', i);
			const end = newline < 0 ? text.length : newline;
			out.push({ kind: 'comment', start: i, end });
			i = codeStart = end;
		} else if (ch === '/' && text[i + 1] === '*') {
			closeCode(i);
			const close = text.indexOf('*/', i + 2);
			const end = close < 0 ? text.length : close + 2;
			out.push({ kind: 'comment', start: i, end });
			i = codeStart = end;
		} else {
			i++;
		}
	}
	closeCode(text.length);
	return out;
}

/** The body of a single-quoted string as a double-quoted one: `\'` becomes `'` and `"` is escaped. */
function convertSingleQuoted(body: string): string {
	let out = '';
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]!;
		if (ch === '\\' && body[i + 1] === "'") {
			out += "'";
			i++;
		} else if (ch === '\\') {
			out += ch + (body[i + 1] ?? '');
			i++;
		} else if (ch === '"') {
			out += '\\"';
		} else {
			out += ch;
		}
	}
	return out;
}

function lineOf(text: string, index: number): number {
	return text.slice(0, index).split('\n').length;
}

function lineAndColumn(text: string, index: number): string {
	const before = text.slice(0, index);
	return `${before.split('\n').length} column ${index - before.lastIndexOf('\n')}`;
}

class SyntaxAt {
	constructor(readonly at: number) {}
}

/** The index of the first character the JSON grammar rejects, or undefined when the text is valid. */
function syntaxErrorAt(text: string): number | undefined {
	let i = 0;
	const ws = () => {
		while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++;
	};
	const expect = (ch: string) => {
		if (text[i] !== ch) throw new SyntaxAt(i);
		i++;
	};
	const string = () => {
		expect('"');
		for (;;) {
			const ch = text[i];
			if (ch === undefined) throw new SyntaxAt(i);
			if (ch === '"') return void i++;
			if (ch === '\\') {
				const next = text[i + 1];
				if (next === undefined || !'"\\/bfnrtu'.includes(next)) throw new SyntaxAt(i + 1);
				if (next !== 'u') {
					i += 2;
					continue;
				}
				if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) throw new SyntaxAt(i + 2);
				i += 6;
				continue;
			}
			if (ch < ' ') throw new SyntaxAt(i);
			i++;
		}
	};
	const number = () => {
		const pattern = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
		pattern.lastIndex = i;
		const match = pattern.exec(text);
		if (!match) throw new SyntaxAt(i);
		i += match[0].length;
	};
	const literal = (word: string) => {
		if (!text.startsWith(word, i)) throw new SyntaxAt(i);
		i += word.length;
	};
	const value = (): void => {
		ws();
		const ch = text[i];
		if (ch === '"') return string();
		if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) return number();
		if (ch === 't') return literal('true');
		if (ch === 'f') return literal('false');
		if (ch === 'n') return literal('null');
		if (ch === '[') {
			i++;
			ws();
			if (text[i] === ']') return void i++;
			for (;;) {
				value();
				ws();
				if (text[i] === ',') {
					i++;
					continue;
				}
				return expect(']');
			}
		}
		if (ch === '{') {
			i++;
			ws();
			if (text[i] === '}') return void i++;
			for (;;) {
				ws();
				string();
				ws();
				expect(':');
				value();
				ws();
				if (text[i] === ',') {
					i++;
					continue;
				}
				return expect('}');
			}
		}
		throw new SyntaxAt(i);
	};
	try {
		value();
		ws();
		if (i < text.length) throw new SyntaxAt(i);
		return undefined;
	} catch (error) {
		if (error instanceof SyntaxAt) return error.at;
		throw error;
	}
}
