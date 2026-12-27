import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JOOMLA_INSTALL_SCRIPT } from '../../../src/cms/joomla';

const hasPhp = spawnSync('php', ['-v']).status === 0;

// the detector is read out of the script, so the test runs the code the install runs
function detector(): string {
	const start = JOOMLA_INSTALL_SCRIPT.indexOf('function bs_script_loaded');
	const end = JOOMLA_INSTALL_SCRIPT.indexOf('\n}\n', start) + 3;
	return JOOMLA_INSTALL_SCRIPT.slice(start, end);
}

describe.skipIf(!hasPhp)('bs_script_loaded', () => {
	it('reports an install script the installer included, even when it returns an anonymous class', () => {
		const dir = mkdtempSync(join(tmpdir(), 'bs-script-'));
		const included = join(dir, 'script.php');
		const absent = join(dir, 'absent.php');
		writeFileSync(included, '<?php\nreturn new class {};\n');
		writeFileSync(absent, '<?php\nreturn new class {};\n');
		const run = join(dir, 'run.php');
		writeFileSync(
			run,
			[
				'<?php',
				detector(),
				`$before = bs_script_loaded(${JSON.stringify(included)});`,
				`include ${JSON.stringify(included)};`,
				`echo json_encode([$before, bs_script_loaded(${JSON.stringify(included)}), bs_script_loaded(${JSON.stringify(absent)})]);`
			].join('\n')
		);
		const out = spawnSync('php', [run], { encoding: 'utf8' });
		expect(JSON.parse(out.stdout)).toEqual([false, true, false]);
	});
});
