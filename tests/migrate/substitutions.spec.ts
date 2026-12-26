import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { substitutionClasses } from '../../src/migrate/substitutions';

/**
 * The substitution list, against the module rather than against itself.
 *
 * A user changes every entry by hand, so a class named here that the module does not define would
 * send somebody looking for a service that is not there. Skips without the sibling and FAILS under
 * `REQUIRE_SIBLINGS=1`, the same asymmetry `target-runtime.spec.ts` uses.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_SRC = resolve(HERE, '..', '..', '..', 'drupflare', 'src');
const present = existsSync(MODULE_SRC);
if (!present && process.env.REQUIRE_SIBLINGS) {
	throw new Error(`no drupflare module checkout at ${MODULE_SRC}, and REQUIRE_SIBLINGS is set.`);
}

function phpFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...phpFiles(path));
		else if (entry.name.endsWith('.php')) out.push(path);
	}
	return out;
}

describe.skipIf(!present)('the substitutions track the module', () => {
	it('names only classes the module actually defines', () => {
		const sources = phpFiles(MODULE_SRC).map((p) => readFileSync(p, 'utf8'));
		for (const full of substitutionClasses()) {
			const short = full.split('\\').pop() as string;
			expect(
				sources.some((s) => new RegExp(`(class|interface)\\s+${short}\\b`).test(s)),
				`${full} is in SUBSTITUTIONS and no class in ${MODULE_SRC} declares ${short}`
			).toBe(true);
		}
	});
});
