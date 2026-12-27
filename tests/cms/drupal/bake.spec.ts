import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BakedFile } from '../../../src/bake/types';
import {
	bakeDrupalSite,
	checkTwigBake,
	missingModules,
	recipesFor,
	shippingModulesFor,
	twigStorageKey,
	type TwigManifest
} from '../../../src/cms/drupal/bake';
import { TWIG_BAKE_OPERATION, TWIG_BAKE_SCRIPT } from '../../../src/cms/drupal/bake-scripts';
import { PROVISION_OPERATION } from '../../../src/cms/drupal/install';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner, TreeHandle } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();
const dec = new TextDecoder();
const PREFIX = 'abc123';
const CLASS = '__TwigTemplate_0123456789abcdef';
const NAME = 'core/themes/olivero/templates/views/views-view--frontpage.html.twig';
const DRUPAL: Record<string, string> = {
	'web/autoload.php': '<?php',
	'web/core/includes/install.core.inc': '<?php',
	'web/core/recipes/page_content_type/recipe.yml': 'name: Page',
	'composer.json': '{}'
};
const REPORT = {
	phpVersion: '8.5.7',
	tables: 1,
	installTasks: 1,
	extraModules: [],
	database: 'sites/default/files/.ht.sqlite'
};

interface Options {
	installExit?: number;
	/** Writes the install's generated hash salt into this output, to test the secret scan. */
	leak?: 'database' | 'settings';
	/** Manifest the twig job writes, given the key the bake will look for. Undefined writes none. */
	manifest?: (key: string) => TwigManifest | undefined;
}

/** A runner that answers the install and the twig job with the outputs the real scripts write. */
function fakeRunner(host: ReturnType<typeof createMemoryHost>, options: Options = {}) {
	const jobs: ExecutionJob[] = [];
	const mounted: TreeHandle[] = [];
	let planted = '';
	const runner: Runner = {
		capabilities: [{ language: 'php', operations: [PROVISION_OPERATION, TWIG_BAKE_OPERATION] }],
		async run(job, tree) {
			jobs.push(job);
			mounted.push(tree);
			const outputs: Record<string, Digest> = {};
			const base: ExecutionResult = {
				exitCode: 0,
				done: true,
				outputs,
				stderr: '',
				wallMs: 1,
				limits: { memoryBytes: job.limits.memoryBytes }
			};
			if (job.operation === PROVISION_OPERATION) {
				planted = (job.input as { secrets: { hashSalt: string } }).secrets.hashSalt;
				outputs['web/sites/default/files/.ht.sqlite'] = await putBytes(
					host.blobs,
					enc.encode(`SQLITE-FAKE${options.leak === 'database' ? planted : ''}`)
				);
				outputs['tmp/buildsmith-result.json'] = await putBytes(
					host.blobs,
					enc.encode(JSON.stringify(REPORT))
				);
				return { ...base, exitCode: options.installExit ?? 0, outputs };
			}
			const key = await twigStorageKey(PREFIX, NAME, CLASS);
			const manifest = options.manifest?.(key);
			if (manifest !== undefined) {
				outputs[`web/sites/default/files/php/twig/${key}`] = await putBytes(
					host.blobs,
					enc.encode(`<?php\nclass ${CLASS} extends Template {}\n`)
				);
				// drupal's file storage writes this beside the templates
				outputs['web/sites/default/files/php/twig/.htaccess'] = await putBytes(
					host.blobs,
					enc.encode('Deny from all\n')
				);
				outputs['tmp/twig-bake.json'] = await putBytes(
					host.blobs,
					enc.encode(JSON.stringify(manifest))
				);
				outputs['tmp/settings.php'] = await putBytes(
					host.blobs,
					enc.encode(
						`<?php\n$settings['hash_salt'] = '${options.leak === 'settings' ? planted : ''}';\n`
					)
				);
			}
			return base;
		}
	};
	return { runner, jobs, mounted };
}

function goodManifest(key: string, targetPhp = '8.5'): TwigManifest {
	return {
		prefix: PREFIX,
		targetPhp,
		builtByPhp: '8.5',
		twigVersion: '3.31.1',
		extensionHash: 'hash',
		storageClass: 'Drupal\\Component\\PhpStorage\\FileStorage',
		templates: { [key]: { name: NAME, cacheKey: NAME, class: CLASS } }
	};
}

async function bake(options: Options = {}, targetPhpMinor = 5, extra = {}) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, { ...DRUPAL, ...extra });
	const { runner, jobs, mounted } = fakeRunner(host, options);
	const run = () =>
		bakeDrupalSite({
			tree: handle,
			runner,
			host,
			meter: new BudgetMeter(defaultBudget()),
			targetPhpMinor
		});
	return { host, jobs, mounted, run };
}

describe('bakeDrupalSite', () => {
	it('returns the database, the settings, the compiled twig and the record', async () => {
		const key = await twigStorageKey(PREFIX, NAME, CLASS);
		const { host, jobs, run } = await bake({ manifest: (k) => goodManifest(k) });
		const files: BakedFile[] = await run();
		const byPath = new Map(files.map((file) => [file.path, dec.decode(file.bytes)]));

		expect(byPath.get('site.sqlite')).toBe('SQLITE-FAKE');
		expect(byPath.get(`sites/default/files/php/twig/${key}`)).toContain(
			`class ${CLASS} extends`
		);
		expect(JSON.parse(byPath.get('twig-bake.json') ?? '{}').prefix).toBe(PREFIX);
		expect(byPath.get('sites/default/settings.php')).toContain("hash_salt'] = '';");
		expect(files.some((file) => file.path.endsWith('.htaccess'))).toBe(false);

		expect(jobs.map((job) => job.operation)).toEqual([
			PROVISION_OPERATION,
			TWIG_BAKE_OPERATION
		]);
		const [installJob, twigJob] = jobs as [ExecutionJob, ExecutionJob];
		const install = installJob.input as { recipes: string[] };
		expect(install.recipes.every((recipe) => recipe.startsWith('web/'))).toBe(true);
		// the shim defines imagegd2, so a database that keeps `gd` builds every derivative eagerly
		const script = await readBytes(host.blobs, installJob.scriptDigest);
		expect(dec.decode(script!)).toContain("'system.image' => ['toolkit' => 'cfw_images']");
		const twig = twigJob.input as { targetMinor: number; webroot: string };
		expect(twig).toMatchObject({ targetMinor: 5, webroot: 'web' });
		expect(await readBytes(host.blobs, twigJob.scriptDigest)).not.toBeNull();
	});

	it('keeps compiled templates a previous build left in the tree away from the twig job', async () => {
		const stale = 'web/sites/default/files/php/twig/from-an-earlier-build';
		const { host, mounted, run } = await bake({ manifest: (k) => goodManifest(k) }, 5, {
			[stale]: '<?php'
		});
		await run();
		// the second job is the twig bake
		const tree = await host.trees.get(mounted[1]!.digest);
		expect(tree!.entries.map((entry) => entry.path)).not.toContain(stale);
	});

	it('refuses a target minor that is not a PHP minor', async () => {
		const { run } = await bake({}, 1.5);
		await expect(run()).rejects.toThrow(/targetPhpMinor/);
	});

	it('fails when the install exits with an error', async () => {
		const { run } = await bake({ installExit: 1 });
		await expect(run()).rejects.toThrow(/exited with code 1/);
	});

	it('fails when the twig job wrote no manifest', async () => {
		const { run } = await bake({ manifest: () => undefined });
		await expect(run()).rejects.toThrow(/wrote no manifest/);
	});

	it('fails when the manifest names a different PHP minor than the one asked for', async () => {
		const { run } = await bake({ manifest: (k) => goodManifest(k, '8.4') });
		await expect(run()).rejects.toThrow(/disagrees with its record/);
	});
});

describe('missingModules', () => {
	it('finds a module at any depth under modules/ and names the ones a tree lacks', () => {
		const paths = [
			'modules/custom/my_blog/my_blog.info.yml',
			'modules/contrib/token/token.info.yml',
			'core/modules/node/node.info.yml',
			'modules/custom/my_forms/README.md'
		];
		expect(missingModules(paths, ['my_blog', 'token', 'node'])).toEqual([]);
		expect(missingModules(paths, ['my_blog', 'my_forms', 'absent'])).toEqual([
			'my_forms',
			'absent'
		]);
	});
});

describe('recipesFor', () => {
	it('applies the shipping recipe to standard only, under the web root', () => {
		expect(recipesFor('standard', '.')).toEqual(['core/recipes/page_content_type']);
		expect(recipesFor('standard', 'docroot')).toEqual([
			'docroot/core/recipes/page_content_type'
		]);
		expect(recipesFor('thunder', '.')).toEqual([]);
	});
});

describe('shippingModulesFor', () => {
	it('keeps the whole shipping set unless a module is skipped', () => {
		expect(shippingModulesFor()).toEqual(['update', 'media', 'drupflare']);
		expect(shippingModulesFor(['media'])).toEqual(['update', 'drupflare']);
		expect(shippingModulesFor(['absent'])).toEqual(['update', 'media', 'drupflare']);
	});
});

describe('twig storage key', () => {
	it('is the prefix, the cut name and the cut URL-safe SHA-256 of the class', async () => {
		const key = await twigStorageKey(PREFIX, NAME, CLASS);
		const hash = createHash('sha256').update(CLASS).digest('base64url').slice(0, 25);
		expect(key).toBe(`${PREFIX}_views-view--frontpage.htm_${hash}`);
	});
});

describe('bakeDrupalSite secret scan', () => {
	it.each(['database', 'settings'] as const)(
		'refuses a bake whose %s holds the generated hash salt, without naming the value',
		async (leak) => {
			const { run, jobs } = await bake({ leak, manifest: (k) => goodManifest(k) });
			const error = await run().then(
				() => new Error('the bake did not refuse'),
				(caught: unknown) => caught as Error
			);
			const salt = (jobs[0]!.input as { secrets: { hashSalt: string } }).secrets.hashSalt;
			expect(error.message).toMatch(/holds the hash salt/);
			expect(error.message).not.toContain(salt);
		}
	);

	it('refuses a supplied database password found in the database, quote and backslash included', async () => {
		const password = String.raw`p"a'\s`;
		const host = createMemoryHost();
		const { handle } = await makeTree(host, DRUPAL);
		const { runner } = fakeRunner(host, { manifest: (k) => goodManifest(k) });
		await expect(
			bakeDrupalSite({
				tree: handle,
				runner,
				host,
				meter: new BudgetMeter(defaultBudget()),
				targetPhpMinor: 5,
				database: {
					driver: 'Drupal\\cfw_do_sqlite\\Driver\\Database\\cfw_do_sqlite',
					form: { database: 'durable-object', password },
					settingsPhp: ''
				},
				readDatabase: async () => enc.encode(`SQLITE-FAKE${password}`)
			})
		).rejects.toThrow(/holds the database password/);
	});

	it('runs the install without an output that holds the settings file', async () => {
		const { run, jobs } = await bake({ manifest: (k) => goodManifest(k) });
		await run();
		const outputs = jobs[0]!.outputs;
		expect(outputs).not.toContain('web/sites/default/settings.php');
		expect(outputs).toContain('installed-settings.php');
	});

	it('ships settings that name no bake-time driver', () => {
		expect(TWIG_BAKE_SCRIPT).toContain("$settingsBody('', true)");
		expect(TWIG_BAKE_SCRIPT).toContain("$input['database'] !== null && !$ship");
	});

	it('records the claimed container, then turns the driver module off before rendering', () => {
		const steps = [
			'INSERT OR REPLACE INTO cfw_packed_container',
			"unset($extension['module'][$driverModule])",
			"Drupal::keyValue('system.schema')->delete($driverModule)",
			'$kernel->rebuildContainer()',
			"foreach ($input['paths'] as $path)"
		].map((step) => TWIG_BAKE_SCRIPT.indexOf(step));
		expect(steps).not.toContain(-1);
		expect(steps).toEqual([...steps].sort((a, b) => a - b));
		// the storage write updates its own cache entry, and the shipped bins keep their rows
		expect(TWIG_BAKE_SCRIPT).not.toContain("'config', 'default'");
	});
});

describe('the twig job secrets', () => {
	it('declares its secrets by name and passes the supplied database password', async () => {
		const password = String.raw`p"a'\s`;
		const host = createMemoryHost();
		const { handle } = await makeTree(host, DRUPAL);
		const { runner, jobs } = fakeRunner(host, { manifest: (k) => goodManifest(k) });
		await bakeDrupalSite({
			tree: handle,
			runner,
			host,
			meter: new BudgetMeter(defaultBudget()),
			targetPhpMinor: 5,
			database: {
				driver: 'Drupal\\cfw_do_sqlite\\Driver\\Database\\cfw_do_sqlite',
				form: { database: 'durable-object', password },
				settingsPhp: ''
			},
			readDatabase: async () => enc.encode('SQLITE-FAKE')
		});
		const twig = jobs[1]!;
		expect(twig.secrets).toEqual(expect.arrayContaining(['hashSalt', 'databasePassword']));
		expect((twig.input as { secrets: Record<string, string> }).secrets.databasePassword).toBe(
			password
		);
	});
});

describe('checkTwigBake', () => {
	it('accepts keys that follow the formula, with files that declare their class', async () => {
		const key = await twigStorageKey(PREFIX, NAME, CLASS);
		const files: BakedFile[] = [
			{
				path: `sites/default/files/php/twig/${key}`,
				bytes: enc.encode(`class ${CLASS} extends Template {}`)
			}
		];
		await expect(checkTwigBake(goodManifest(key), files, '8.5')).resolves.toBeUndefined();
	});

	it('rejects a key that the formula does not produce', async () => {
		const files: BakedFile[] = [
			{ path: 'sites/default/files/php/twig/wrong', bytes: enc.encode(`class ${CLASS} `) }
		];
		await expect(checkTwigBake(goodManifest('wrong'), files, '8.5')).rejects.toThrow(
			/not the formula/
		);
	});
});

describe('the twig job driver digest', () => {
	it('passes the driver digest the caller gives, and null when it gives none', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, DRUPAL);
		const base = {
			tree: handle,
			host,
			meter: new BudgetMeter(defaultBudget()),
			targetPhpMinor: 5,
			readDatabase: async () => enc.encode('SQLITE-FAKE')
		};

		const given = fakeRunner(host, { manifest: (k) => goodManifest(k) });
		await bakeDrupalSite({ ...base, runner: given.runner, driverDigest: 'c40d7380144d0e8e' });
		expect((given.jobs[1]!.input as { driverDigest: string | null }).driverDigest).toBe(
			'c40d7380144d0e8e'
		);

		const omitted = fakeRunner(host, { manifest: (k) => goodManifest(k) });
		await bakeDrupalSite({ ...base, runner: omitted.runner });
		expect((omitted.jobs[1]!.input as { driverDigest: string | null }).driverDigest).toBeNull();
	});
});
