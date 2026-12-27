import { describe, expect, it } from 'vitest';
import { STRIPPABLE, stripPhpComments } from '../../src/bake/strip-comments';

const enc = new TextEncoder();
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const strip = (name: string, source: string) => dec(stripPhpComments(name, enc.encode(source)));

describe('stripPhpComments', () => {
	it('drops line and hash comments and keeps every line break', () => {
		const src = '<?php\n// one\n$a = 1; # two\n/* three\n four */\necho $a;\n';
		const out = strip('a.php', src);
		expect(out).toBe('<?php\n \n$a = 1;  \n\n\necho $a;\n');
		expect(out.split('\n')).toHaveLength(src.split('\n').length);
	});

	it('keeps a docblock with an annotation tag and drops a plain one', () => {
		const tagged = '<?php\n/**\n * Foo.\n * @Entity\n */\nfunction f() {}\n';
		expect(strip('a.php', tagged)).toBe(tagged);
		expect(strip('a.php', '<?php\n/** Plain. */\nfunction g() {}\n')).toBe(
			'<?php\n \nfunction g() {}\n'
		);
	});

	it('leaves an empty docblock where a dropped one would attach to a kept one', () => {
		const src = '<?php\n/**\n * @Entity\n */\n$x = 1;\n/** Plain. */\nfunction g() {}\n';
		expect(strip('a.php', src)).toBe(
			'<?php\n/**\n * @Entity\n */\n$x = 1;\n/** */ \nfunction g() {}\n'
		);
	});

	it('keeps a docblock that carries a WordPress header, as the worker does', () => {
		const plugin = '<?php\n/**\n * Plugin Name: Host\n */\nfunction f() {}\n';
		expect(strip('drupflare-host.php', plugin)).toBe(plugin);
		const pattern = '<?php\n/**\n * Title: Hero\n * Slug: theme/hero\n */\nfunction g() {}\n';
		expect(strip('hero.php', pattern)).toBe(pattern);
		expect(strip('a.php', '<?php\n/** Plain. */\nfunction h() {}\n')).toBe(
			'<?php\n \nfunction h() {}\n'
		);
	});

	it('keeps plain docblocks in .install files', () => {
		const src = '<?php\n/** Plain. */\nfunction install() {}\n';
		expect(strip('drupal.install', src)).toBe(src);
		expect(strip('drupal.module', src)).not.toBe(src);
	});

	it('does not touch comment markers inside strings and heredocs', () => {
		const src =
			'<?php\n$a = \'// not a comment\';\n$b = "/* nor this */";\n$c = <<<EOT\n# still text\n// text\nEOT;\n';
		expect(strip('a.php', src)).toBe(src);
	});

	it('ends a line comment at a close tag', () => {
		expect(strip('a.php', '<?php\n// a ?>tail\n')).toBe('<?php\n ?>tail\n');
	});

	it('keeps attributes, which start with #[', () => {
		const src = '<?php\n#[Attr]\nclass A {}\n';
		expect(strip('a.php', src)).toBe(src);
	});

	it('handles CRLF line endings', () => {
		expect(strip('a.php', '<?php\r\n// x\r\n$a = 1;\r\n')).toBe('<?php\r\n \r\n$a = 1;\r\n');
	});

	it('writes the bytes back as they came in, including ones that are not UTF-8', () => {
		const src = new Uint8Array([
			...enc.encode('<?php\n$a = "'),
			0xe9,
			...enc.encode('";\n// '),
			0xff,
			...enc.encode('\n')
		]);
		const out = stripPhpComments('a.php', src);
		expect(Array.from(out)).toEqual(
			Array.from(
				new Uint8Array([...enc.encode('<?php\n$a = "'), 0xe9, ...enc.encode('";\n \n')])
			)
		);
	});

	it('returns an empty file for an empty file', () => {
		expect(strip('a.php', '')).toBe('');
	});
});

describe('STRIPPABLE', () => {
	it('matches the Drupal extensions that can carry PHP and nothing else', () => {
		for (const name of ['a.php', 'a.module', 'a.install', 'a.inc', 'a.theme', 'a.profile']) {
			expect(STRIPPABLE.test(name)).toBe(true);
		}
		for (const name of ['a.yml', 'a.twig', 'a.php.bak', 'a.phtml']) {
			expect(STRIPPABLE.test(name)).toBe(false);
		}
	});
});
