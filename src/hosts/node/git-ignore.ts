/** One ignore file's text and the directory it applies from. The root is ''. */
export interface IgnoreSource {
	base: string;
	text: string;
}

/**
 * Builds the ignore test for `git status`. Sources come highest precedence first: a deeper
 * `.gitignore` beats a shallower one, and `.git/info/exclude` comes last. A path under an excluded
 * directory is excluded, whatever a later pattern says, as git does.
 */
export function createIgnore(sources: IgnoreSource[]): (path: string, isDir: boolean) => boolean {
	const rules = sources.flatMap(({ base, text }) =>
		text
			.split('\n')
			.map((line) => parseLine(base, line))
			.filter((rule) => rule !== undefined)
			.reverse()
	);
	const excluded = (path: string, isDir: boolean): boolean => {
		for (const rule of rules) {
			if (rule.dirOnly && !isDir) continue;
			if (applies(rule, path)) return !rule.negated;
		}
		return false;
	};
	return (path, isDir) => {
		const parts = path.split('/');
		for (let i = 1; i < parts.length; i++) {
			if (excluded(parts.slice(0, i).join('/'), true)) return true;
		}
		return excluded(path, isDir);
	};
}

interface Rule {
	base: string;
	negated: boolean;
	dirOnly: boolean;
	/** A pattern with a slash matches from `base`; one without matches any basename. */
	anchored: boolean;
	pattern: RegExp;
}

function parseLine(base: string, raw: string): Rule | undefined {
	let line = raw.replace(/\r$/, '').replace(/(?<!\\)[ \t]+$/, '');
	if (line === '' || line.startsWith('#')) return undefined;
	const negated = line.startsWith('!');
	if (negated) line = line.slice(1);
	const dirOnly = line.endsWith('/');
	if (dirOnly) line = line.slice(0, -1);
	const anchored = line.includes('/');
	if (line.startsWith('/')) line = line.slice(1);
	if (line === '') return undefined;
	return { base, negated, dirOnly, anchored, pattern: new RegExp(`^${glob(line)}$`) };
}

function applies(rule: Rule, path: string): boolean {
	if (rule.base !== '' && !path.startsWith(`${rule.base}/`)) return false;
	const rel = rule.base === '' ? path : path.slice(rule.base.length + 1);
	const target = rule.anchored ? rel : rel.slice(rel.lastIndexOf('/') + 1);
	return rule.pattern.test(target);
}

/** Translates a gitignore glob to a regular expression body. `*` and `?` stop at a slash. */
function glob(pattern: string): string {
	let out = '';
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		if (c === '*' && pattern[i + 1] === '*') {
			const atStart = i === 0 || pattern[i - 1] === '/';
			if (atStart && pattern[i + 2] === '/') {
				out += '(?:.*/)?';
				i += 2;
			} else if (atStart && i + 2 === pattern.length) {
				out += '.*';
				i += 1;
			} else {
				out += '[^/]*';
				i += 1;
			}
		} else if (c === '*') {
			out += '[^/]*';
		} else if (c === '?') {
			out += '[^/]';
		} else if (c === '[' && pattern.indexOf(']', i + 2) !== -1) {
			const close = pattern.indexOf(']', i + 2);
			const body = pattern.slice(i + 1, close);
			const negate = body.startsWith('!') || body.startsWith('^');
			const members = (negate ? body.slice(1) : body).replace(/\\/g, '\\\\');
			out += `(?!/)[${negate ? '^' : ''}${members}]`;
			i = close;
		} else if (c === '\\' && i + 1 < pattern.length) {
			out += escape(pattern[++i]!);
		} else {
			out += escape(c);
		}
	}
	return out;
}

function escape(c: string): string {
	return c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
