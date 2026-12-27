import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { modulesModule } from '../../src/worker/modules';

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function worker(modulesYml: string): string {
	const root = mkdtempSync(join(tmpdir(), 'worker-modules-'));
	dirs.push(root);
	mkdirSync(join(root, 'config'));
	writeFileSync(join(root, 'config', 'modules.yml'), modulesYml);
	return root;
}

const FIXTURE = `cron:
  known: [cron_a, cron_b]
  policy:
    cron_a: { run: true }
    cron_b: { run: false, reason: off }
modules:
  views:
    needs: [db]
    why: lists
    shipping: true
  claro:
    kind: theme
`;

describe('modulesModule', () => {
	it('emits the cron policy and the theme list from config/modules.yml', () => {
		const text = modulesModule(worker(FIXTURE));
		expect(text).toContain('"cron_b": { run: false, reason: "off" }');
		expect(text).toContain(
			'export const GENERATED_THEMES: readonly string[] = [\n\t"claro"\n];'
		);
		expect(text).toContain(
			'export const GENERATED_SHIPPING_CONTRIB: readonly string[] = [\n\t"views"\n];'
		);
	});

	it('refuses a cron policy that names a hook the known list does not', () => {
		const root = worker(FIXTURE.replace('cron_a: { run: true }', 'cron_z: { run: true }'));
		expect(() => modulesModule(root)).toThrow('cron.policy names cron_z');
	});

	it('refuses a run that is not a boolean, which would land in the source as code', () => {
		const root = worker(FIXTURE.replace('{ run: true }', "{ run: 'process.exit()' }"));
		expect(() => modulesModule(root)).toThrow('cron.policy cron_a needs a boolean run');
	});
});
