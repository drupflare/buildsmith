import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tokenize } from '../../node_modules/@drupflare/anachron/dist/php-tokens.js';
import { scanClasses } from '../../src/composer/php-scan';

// The anachron package entry cannot load under vitest (extensionless internal imports), so the
// test imports its tokenizer module directly. Production code takes the tokenizer as a parameter.
const scan = (source: string) => scanClasses(source, tokenize);

describe('PHP class scanning', () => {
	it('finds declarations under both namespace forms', () => {
		expect(scan('<?php\nnamespace Foo\\Bar;\nclass A {}\ninterface B {}')).toEqual([
			'Foo\\Bar\\A',
			'Foo\\Bar\\B'
		]);
		expect(
			scan(
				'<?php namespace One { class A {} }\nnamespace Two { trait T {} enum E: string {} }'
			)
		).toEqual(['One\\A', 'Two\\T', 'Two\\E']);
	});

	it('reads modifiers, traits, interfaces and backed enums', () => {
		const source = `<?php
			namespace N;
			abstract class A {}
			final class B {}
			readonly class C {}
			trait T {}
			interface I {}
			enum Suit: string { case Hearts = 'h'; }
			enum Plain { case X; }
		`;
		expect(scan(source)).toEqual([
			'N\\A',
			'N\\B',
			'N\\C',
			'N\\T',
			'N\\I',
			'N\\Suit',
			'N\\Plain'
		]);
	});

	it('ignores anonymous classes, class constants and member access', () => {
		const source = `<?php
			namespace N;
			$a = new class(1) extends Base {};
			$b = new class implements I {};
			$c = new class {};
			$name = Foo::class;
			$d = $obj->class;
			$e = $obj?->class;
			class Real {}
		`;
		expect(scan(source)).toEqual(['N\\Real']);
	});

	it('finds declarations inside conditional blocks', () => {
		expect(scan('<?php\nif (!class_exists("X")) { class X {} }')).toEqual(['X']);
	});

	it('skips strings, heredoc, nowdoc, comments and inline HTML', () => {
		const source = `<?php
			// class Commented {}
			/* interface AlsoCommented {} */
			$s = "class InString {}";
			$h = <<<EOT
			class InHeredoc {}
			EOT;
			$n = <<<'EOT'
			class InNowdoc {}
			EOT;
			?>
			<p>class InHtml {}</p>
			<?php
			class Found {}
		`;
		expect(scan(source)).toEqual(['Found']);
	});

	it('finds the declarations of a file with no namespace', () => {
		expect(scan('<?php\nclass Top {}\nclass Other extends Top {}')).toEqual(['Top', 'Other']);
		expect(scan('<?php\nfunction f() { return 1; }')).toEqual([]);
	});
});

const oracle = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus-native/varbase/site');

describe.skipIf(!existsSync(join(oracle, 'vendor/composer/autoload_classmap.php')))(
	'PHP class scanning against the Composer oracle',
	() => {
		it('finds every class the optimized classmap maps to 200 sampled files', () => {
			const vendor = join(oracle, 'vendor');
			const classmap = readFileSync(join(vendor, 'composer/autoload_classmap.php'), 'utf8');
			const byFile = new Map<string, string[]>();
			for (const m of classmap.matchAll(
				/^ {4}'((?:[^'\\]|\\.)*)' => \$(vendorDir|baseDir) \. '([^']*)',$/gm
			)) {
				const cls = m[1]!.replace(/\\\\/g, '\\');
				const root = m[2] === 'vendorDir' ? vendor : oracle;
				const file = join(root, m[3]!);
				byFile.set(file, [...(byFile.get(file) ?? []), cls]);
			}
			const files = [...byFile.keys()].sort();
			const step = Math.max(1, Math.floor(files.length / 200));
			const sample = files.filter((_, i) => i % step === 0).slice(0, 200);
			let missing = 0;
			for (const file of sample) {
				const found = new Set(scan(readFileSync(file, 'utf8')));
				for (const cls of byFile.get(file)!) if (!found.has(cls)) missing++;
			}
			expect(sample.length).toBe(200);
			expect(missing).toBe(0);
		});
	}
);
