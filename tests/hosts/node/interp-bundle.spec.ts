import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeEngineInterpreter } from '../../../src/hosts/node/interp-bundle';

function tree(root: string, files: Record<string, string>): string {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}

describe('writeEngineInterpreter', () => {
	const base = mkdtempSync(join(tmpdir(), 'interp-bundle-'));
	const rom = tree(join(base, 'rom'), {
		'cfw_do_sqlite.info.yml': 'name: rom\n',
		'src/pdo-shim.php': '<?php\n'
	});

	it('imports the interpreter and stand-ins from the checkout and inlines rom', async () => {
		const worker = tree(join(base, 'worker'), {
			'.interp/php8.5-worker.unified.mjs': '',
			'.interp/php8.5.unified.wasm': ''
		});
		const written = await writeEngineInterpreter(join(base, 'out'), { worker });
		const text = readFileSync(written.entry, 'utf8');
		expect(written.rom).toBe(rom);
		expect(text).toContain(JSON.stringify(join(worker, '.interp/php8.5.unified.wasm')));
		expect(text).toContain(JSON.stringify(join(worker, 'src/site/shims/mysqli-fix.ts')));
		expect(text).toContain('[EXTENSIONS_FIX, PHP_CODEC, MB_FIX,');
		// a real Fiber aborts the interpreter, so the stand-in class ships with the module
		expect(text).toContain(JSON.stringify(join(worker, 'src/site/shims/fiber-shim.ts')));
		expect(text).toContain('MYSQLI_FIX, FIBER_SHIM]');
		expect(text).toContain('"src/pdo-shim.php":"<?php\\n"');
	});

	it('refuses a checkout with no restored interpreter', async () => {
		const bare = tree(join(base, 'bare'), { 'package.json': '{}' });
		await expect(writeEngineInterpreter(join(base, 'out2'), { worker: bare })).rejects.toThrow(
			'.interp/php8.5-worker.unified.mjs'
		);
	});
});
