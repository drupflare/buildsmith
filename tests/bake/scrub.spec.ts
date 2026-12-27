import { describe, expect, it } from 'vitest';
import { scrubSecrets } from '../../src/bake/scrub';
import type { BakedFile } from '../../src/bake/types';
import { BuildsmithError } from '../../src/core/errors';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const SECRET = 'Qx7mPzT2vLr9KdWb4NcYfHg8';

function file(path: string, body: string): BakedFile {
	return { path, bytes: enc(body) };
}

describe('scrubSecrets', () => {
	it.each(['sites/default/settings.php', 'sites/build/settings.php'])(
		'blanks the hash_salt in %s and keeps the rest of the file',
		(path) => {
			const body = `<?php\n$databases = [];\n$settings['hash_salt'] = '${SECRET}';\n$x = 1;\n`;
			const out = scrubSecrets([file(path, body), file('other.php', '<?php\n')]);
			const text = dec(out.files.find((f) => f.path === path)!.bytes);
			expect(text).not.toContain(SECRET);
			expect(text).toContain("$settings['hash_salt'] = '';");
			expect(text).toContain('$databases = [];\n');
			expect(text).toContain('$x = 1;');
			expect(out.scrubbed).toEqual([{ path, kind: 'hash_salt' }]);
		}
	);

	it('leaves files outside the rules byte-identical', () => {
		const other = file('modules/x.php', `$settings['hash_salt'] = '';\n`);
		const out = scrubSecrets([
			file('sites/default/settings.php', `$settings['hash_salt'] = '${SECRET}';`),
			other
		]);
		expect(out.files[1]).toBe(other);
	});

	it('returns a clean set unchanged, and a second pass finds nothing', () => {
		const once = scrubSecrets([
			file('sites/default/settings.php', `$settings['hash_salt'] = '${SECRET}';`)
		]);
		const twice = scrubSecrets(once.files);
		expect(twice.scrubbed).toEqual([]);
		expect(twice.files).toEqual(once.files);
	});

	it('does not treat the documented file_get_contents example as a secret', () => {
		const body = "// $settings['hash_salt'] = file_get_contents('/run/salt');\n";
		const out = scrubSecrets([file('sites/default/settings.php', body)]);
		expect(out.scrubbed).toEqual([]);
	});

	it('refuses a live salt in a file no rule names, without printing it', () => {
		const err = (() => {
			try {
				scrubSecrets([
					file(
						'sites/example/settings.local.php',
						`$settings['hash_salt'] = '${SECRET}';`
					)
				]);
			} catch (e) {
				return e;
			}
		})();
		expect(err).toBeInstanceOf(BuildsmithError);
		expect((err as BuildsmithError).code).toBe('PolicyDenied');
		expect((err as Error).message).toContain('sites/example/settings.local.php');
		expect((err as Error).message).not.toContain(SECRET);
	});

	it('refuses an indented assignment the anchored rewrite does not reach', () => {
		expect(() =>
			scrubSecrets([
				file(
					'sites/default/settings.php',
					`if (x) {\n  $settings['hash_salt'] = '${SECRET}';\n}`
				)
			])
		).toThrow(BuildsmithError);
	});
});
