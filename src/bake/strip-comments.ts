import { tokenize } from '@drupflare/anachron';

/** The Drupal file extensions that can carry PHP. */
export const STRIPPABLE = /\.(php|module|install|inc|theme|profile)$/;

const SKIPPED = new Set(['T_WHITESPACE', 'T_COMMENT', 'T_DOC_COMMENT']);
const ANNOTATED = /@[A-Z\\]/;
// WordPress reads a plugin, pattern or template by its header comment
const HEADER = /^[ \t\/*#@]*(Plugin Name|Theme Name|Template Name|Block Name|Title|Slug):/im;

/**
 * Removes PHP comments and docblocks without an annotation tag or a WordPress header, byte for byte
 * as the worker's `strip-comments.php` does. Line breaks stay, so line numbers do not move.
 * `.install` files keep every docblock. Throws when the code tokens change.
 */
export function stripPhpComments(name: string, body: Uint8Array): Uint8Array {
	const src = latin1(body);
	const keepDocs = name.endsWith('.install');
	const parts: string[] = [];
	// PHP attaches a declaration to the last docblock seen, so once a kept one is pending a dropped
	// one becomes an empty docblock, as the worker does for the rest of the file.
	let keptPending = false;
	for (const t of tokenize(src)) {
		if (t.t === 'T_DOC_COMMENT' && (keepDocs || ANNOTATED.test(t.s))) {
			keptPending = true;
			parts.push(t.s);
		} else if ((t.t === 'T_COMMENT' || t.t === 'T_DOC_COMMENT') && HEADER.test(t.s)) {
			keptPending = keptPending || t.t === 'T_DOC_COMMENT';
			parts.push(t.s);
		} else if (t.t === 'T_COMMENT' || t.t === 'T_DOC_COMMENT') {
			const lines = t.s.split('\n').length - 1;
			const gap = lines > 0 ? '\n'.repeat(lines) : ' ';
			parts.push(t.t === 'T_DOC_COMMENT' && keptPending ? `/** */${gap}` : gap);
		} else {
			parts.push(t.s);
		}
	}
	const out = parts.join('');
	if (!sameCode(src, out)) throw new Error(`strip-comments: ${name} changed its code tokens`);
	return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

function sameCode(before: string, after: string): boolean {
	const a = codeTexts(before);
	const b = codeTexts(after);
	return a.length === b.length && a.every((text, i) => text === b[i]);
}

function codeTexts(src: string): string[] {
	return tokenize(src)
		.filter((t) => !SKIPPED.has(t.t))
		.map((t) => t.s);
}

/** One char per byte, so the tokenizer sees the bytes PHP sees and the output maps back exactly. */
function latin1(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return out;
}
