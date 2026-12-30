import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { TreeManifest } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { diagnose } from '../../src/repair/diagnose';
import type { Stage } from '../../src/repair/types';
import { makeTree } from '../utils/tree';

const MIB3 = 3 * 1024 * 1024;

async function setup(files: Record<string, string>, bigPaths: string[] = []) {
	const host = createMemoryHost();
	const { manifest } = await makeTree(host, files);
	const tree: TreeManifest = {
		...manifest,
		entries: manifest.entries.map((entry) =>
			bigPaths.includes(entry.path) ? { ...entry, size: MIB3 } : entry
		)
	};
	return { host, tree };
}

function run(stage: Stage, host: Awaited<ReturnType<typeof setup>>['host'], tree: TreeManifest) {
	return diagnose({ stage, tree, host, meter: new BudgetMeter(defaultBudget()) });
}

const PROJECT = {
	'site/composer.json': '{"name":"x/site"}',
	'site/web/core/lib/Drupal.php': "<?php\nfinal class Drupal {\n\tconst VERSION = '11.0.0';\n}"
};

describe('diagnose', () => {
	it('flags a credential file at upload and marks the safe drop', async () => {
		const { host, tree } = await setup({
			'site/.env': 'DB_PASS=x',
			'site/web/sites/default/settings.php': '<?php'
		});
		const { findings } = await run('upload', host, tree);
		const secrets = findings.filter((f) => f.code === 'secret-file');
		expect(secrets.map((f) => f.file)).toEqual([
			'site/.env',
			'site/web/sites/default/settings.php'
		]);
		expect(secrets[0]).toMatchObject({
			severity: 'warn',
			stage: 'upload',
			repair: { id: 'upload.drop-secrets', klass: 'safe', auto: true, needsSnapshot: false }
		});
		expect(JSON.stringify(secrets)).not.toContain('DB_PASS');
	});

	it('reports what detection could not tell', async () => {
		const { host, tree } = await setup({ 'loose/readme.txt': 'hello' });
		const { findings } = await run('upload', host, tree);
		expect(findings).toContainEqual(
			expect.objectContaining({ code: 'no-cms', severity: 'block', repair: null })
		);
	});

	it('still runs the shared checks on a tree no framework is recognized in', async () => {
		const { host, tree } = await setup({ 'loose/.env': 'DB_PASS=x' });
		const { findings } = await run('upload', host, tree);
		expect(findings.map((f) => f.code)).toEqual(
			expect.arrayContaining(['no-cms', 'secret-file'])
		);
	});

	it('runs a stage check only at its stage', async () => {
		const { host, tree } = await setup({ ...PROJECT, 'site/web/modules/big/big.bin': 'x' }, [
			'site/web/modules/big/big.bin'
		]);
		const upload = await run('upload', host, tree);
		expect(upload.findings.some((f) => f.code === 'oversize-file')).toBe(false);
		const preinstall = await run('preinstall', host, tree);
		expect(preinstall.findings).toContainEqual(
			expect.objectContaining({
				code: 'oversize-file',
				file: 'site/web/modules/big/big.bin',
				severity: 'block',
				repair: expect.objectContaining({
					id: 'delivery.drop-oversize',
					klass: 'stateful',
					auto: false,
					needsSnapshot: true
				})
			})
		);
	});

	it('leaves an oversize upload alone, since it is not delivered', async () => {
		const { host, tree } = await setup(
			{ ...PROJECT, 'site/web/sites/default/files/movie.bin': 'x' },
			['site/web/sites/default/files/movie.bin']
		);
		const { findings } = await run('preinstall', host, tree);
		expect(findings.some((f) => f.code === 'oversize-file')).toBe(false);
	});

	it('flags a composer.lock with no installed.json at build, and clears it once present', async () => {
		const lock = '{"packages":[],"packages-dev":[]}';
		const missing = await setup({ ...PROJECT, 'site/composer.lock': lock });
		const found = await run('build', missing.host, missing.tree);
		expect(found.findings).toContainEqual(
			expect.objectContaining({
				code: 'lock-without-installed',
				file: 'site/composer.lock',
				severity: 'warn',
				repair: null
			})
		);
		const present = await setup({
			...PROJECT,
			'site/composer.lock': lock,
			'site/vendor/composer/installed.json': '{"packages":[]}'
		});
		const clear = await run('build', present.host, present.tree);
		expect(clear.findings.some((f) => f.code === 'lock-without-installed')).toBe(false);
	});

	it('lists a runtime-dependent check as unchecked when no runtime is given', async () => {
		const { host, tree } = await setup({
			...PROJECT,
			'site/composer.lock':
				'{"packages":[{"name":"drupal/token","version":"1.0.0"}],"packages-dev":[]}'
		});
		const { findings, unchecked } = await run('preinstall', host, tree);
		expect(unchecked).toContainEqual({ id: 'package-version', needs: ['the runtime lock'] });
		expect(findings.some((f) => f.code === 'package-version-differs')).toBe(false);
	});

	it('gives the same finding ids for the same tree', async () => {
		const { host, tree } = await setup({ 'site/.env': 'x', ...PROJECT });
		const first = await run('upload', host, tree);
		const second = await run('upload', host, tree);
		expect(first.findings.map((f) => f.id)).toEqual(second.findings.map((f) => f.id));
		expect(first.findings.map((f) => f.id)).toContain('secret-file|site/.env|');
	});

	it('marks the CMS checks unchecked for a tree with no check set', async () => {
		const { host, tree } = await setup({
			'wp-includes/version.php': "<?php\n$wp_version = '6.5';\n"
		});
		const { unchecked } = await run('preinstall', host, tree);
		expect(unchecked).toContainEqual({
			id: 'cms-checks',
			needs: ['a check set for wordpress']
		});
	});
});
