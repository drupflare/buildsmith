/** The kind and text of one PHP token. Any tokenizer whose tokens carry these fields can feed the scanner. */
export interface ScanToken {
	t: string;
	s: string;
}

/** Turns PHP source into tokens. Kept as a parameter so the tokenizer can be swapped. */
export type TokenSource = (source: string) => readonly ScanToken[];

const SKIPPED = new Set(['T_WHITESPACE', 'T_COMMENT', 'T_DOC_COMMENT']);
const MEMBER_ACCESS = new Set([
	'T_DOUBLE_COLON',
	'T_OBJECT_OPERATOR',
	'T_NULLSAFE_OBJECT_OPERATOR'
]);

/**
 * Lists the fully qualified names of the classes, interfaces, traits and enums declared by a token
 * stream, in source order. Anonymous classes, `Foo::class` and `->class` are not declarations.
 */
export function scanClassTokens(tokens: readonly ScanToken[]): string[] {
	const sig = tokens.filter((tok) => !SKIPPED.has(tok.t));
	const classes: string[] = [];
	let namespace = '';
	for (let i = 0; i < sig.length; i++) {
		const tok = sig[i]!;
		if (tok.t === 'T_NAMESPACE') {
			const next = sig[i + 1];
			const named =
				next !== undefined && (next.t === 'T_STRING' || next.t === 'T_NAME_QUALIFIED');
			const end = sig[i + (named ? 2 : 1)];
			if (end?.s === ';' || end?.s === '{') {
				namespace = named ? `${next.s}\\` : '';
				i += named ? 2 : 1;
			}
			continue;
		}
		if (!['T_CLASS', 'T_INTERFACE', 'T_TRAIT', 'T_ENUM'].includes(tok.t)) continue;
		if (MEMBER_ACCESS.has(sig[i - 1]?.t ?? '')) continue;
		const name = sig[i + 1];
		if (name?.t !== 'T_STRING') continue;
		classes.push(namespace + name.s);
	}
	return classes;
}

/** Lists the fully qualified names of the classes, interfaces, traits and enums in PHP source. */
export function scanClasses(source: string, tokenize: TokenSource): string[] {
	return scanClassTokens(tokenize(source));
}
