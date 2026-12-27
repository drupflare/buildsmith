import { execFile, execFileSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	isSecretPath,
	planArchive,
	planCodeArchive,
	type ArchivePlan
} from '../../src/migrate/collect';
import { readOnlyTransport } from '../../src/migrate/copy';
import type { Transport } from '../../src/migrate/transport';
import { assertSafePath } from '../../src/storage/manifest';
import { refusal } from './helpers';

/** the host is this machine's own shell, so the commands really run */
function sh(command: string): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			'/bin/sh',
			['-c', command],
			{ encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) =>
				resolve({
					code: error ? Number(error.code) || 1 : 0,
					stdout,
					stderr: stderr.toString()
				})
		);
	});
}

const host = (): Transport =>
	readOnlyTransport({
		label: 'local',
		async exec(command) {
			const got = await sh(command);
			return { code: got.code, stdout: got.stdout.toString(), stderr: got.stderr };
		},
		async download(command, out) {
			const got = await sh(command);
			writeFileSync(out, got.stdout);
			return { code: got.code, stderr: got.stderr, bytes: got.stdout.length };
		}
	});

function tree(files: Record<string, string>, links: Record<string, string> = {}): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'collect-')));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	for (const [path, target] of Object.entries(links)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		symlinkSync(target, join(root, path));
	}
	return root;
}

/** runs the planned command and unpacks what came back, as `path -> text` */
async function collected(plan: ArchivePlan): Promise<Record<string, string>> {
	const dir = mkdtempSync(join(tmpdir(), 'collect-out-'));
	const archive = join(dir, 'a.tar');
	const got = await host().download(plan.command!, archive);
	expect(got.code, got.stderr).toBe(0);
	const listed = execFileSync('tar', ['-tf', archive]).toString().split('\n').filter(Boolean);
	// what importArchive would refuse
	for (const entry of listed) assertSafePath(entry.replace(/\/$/, ''));
	mkdirSync(join(dir, 'x'));
	execFileSync('tar', ['-xf', archive, '-C', join(dir, 'x')]);
	const out: Record<string, string> = {};
	const walk = (at: string, rel: string) => {
		for (const name of readdirSync(at)) {
			const path = rel === '' ? name : `${rel}/${name}`;
			if (statSync(join(at, name)).isDirectory()) walk(join(at, name), path);
			else out[path] = readFileSync(join(at, name), 'utf8');
		}
	};
	walk(join(dir, 'x'), '');
	return out;
}

const skippedAt = (plan: ArchivePlan) =>
	Object.fromEntries(plan.skipped.map((s) => [s.path, s.reason]));

describe('planArchive and links', () => {
	it('follows a link that stays inside the project', async () => {
		const root = tree(
			{ 'shared/files/photo.txt': 'upload', 'web/sites/default/x': '' },
			{ 'web/sites/default/files': '../../../shared/files' }
		);
		const plan = await planArchive(host(), {
			base: `${root}/web/sites/default`,
			paths: ['files'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({ 'files/photo.txt': 'upload' });
		expect(plan.skipped).toEqual([]);
		expect(plan.followed).toEqual([{ path: 'files', target: `${root}/shared/files` }]);
	});

	it('refuses a link that leaves the project and reports where it led', async () => {
		const outside = tree({ 'secret.txt': 'OUTSIDE' });
		const root = tree(
			{ 'modules/a/a.module': 'code' },
			{ 'modules/a/etc': outside, 'modules/b': `${outside}/secret.txt` }
		);
		const plan = await planArchive(host(), {
			base: root,
			paths: ['modules'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({ 'modules/a/a.module': 'code' });
		expect(plan.skipped).toEqual([
			{ path: 'modules/a/etc', reason: 'outside', target: outside },
			{ path: 'modules/b', reason: 'outside', target: `${outside}/secret.txt` }
		]);
	});

	it('takes an outside directory only when the caller allows it', async () => {
		const shared = tree({ 'photo.txt': 'upload' });
		const root = tree({ 'sites/default/x': '' }, { 'sites/default/files': shared });
		const at = { base: `${root}/sites/default`, paths: ['files'], projectRoot: root };

		const refused = await planArchive(host(), at);
		expect(refused.command).toBeNull();
		expect(skippedAt(refused)).toEqual({ files: 'outside' });

		const allowed = await planArchive(host(), { ...at, allow: [shared] });
		expect(await collected(allowed)).toEqual({ 'files/photo.txt': 'upload' });
	});

	it('leaves secrets behind under any name a link gives them', async () => {
		const root = tree(
			{
				'sites/default/settings.php': 'SECRET-DB',
				'sites/other/settings.local.php': 'SECRET-OTHER',
				'sites/other/info.txt': 'fine',
				'.env': 'SECRET-ENV',
				'modules/a/a.module': 'code',
				'modules/a/server.key': 'SECRET-KEY'
			},
			{
				'modules/a/config.inc': '../../sites/default/settings.php',
				'modules/a/env.txt': '../../.env',
				'modules/a/other': '../../sites/other'
			}
		);
		const plan = await planArchive(host(), {
			base: root,
			paths: ['modules'],
			projectRoot: root
		});
		const got = await collected(plan);
		expect(got).toEqual({
			'modules/a/a.module': 'code',
			'modules/a/other/info.txt': 'fine'
		});
		expect(skippedAt(plan)).toEqual({
			'modules/a/config.inc': 'secret',
			'modules/a/env.txt': 'secret',
			'modules/a/other/settings.local.php': 'secret',
			'modules/a/server.key': 'secret'
		});
	});

	it('collects a symlinked module and still checks the links inside it', async () => {
		const outside = tree({ passwd: 'OUTSIDE' });
		const root = tree(
			{ 'packages/linked/linked.info.yml': 'name: linked', 'web/index.php': '' },
			{
				'web/modules/custom/linked': '../../../packages/linked',
				'packages/linked/passwd': `${outside}/passwd`
			}
		);
		const plan = await planArchive(host(), {
			base: root,
			paths: ['web/modules'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({
			'web/modules/custom/linked/linked.info.yml': 'name: linked'
		});
		expect(skippedAt(plan)).toEqual({ 'web/modules/custom/linked/passwd': 'outside' });
	});

	it('reports a dead link and a looping one instead of failing', async () => {
		const root = tree(
			{ 'modules/a/a.module': 'code' },
			{ 'modules/a/gone': './nothing-here', 'modules/a/up': '..' }
		);
		const plan = await planArchive(host(), {
			base: root,
			paths: ['modules'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({ 'modules/a/a.module': 'code' });
		expect(skippedAt(plan)).toEqual({ 'modules/a/gone': 'missing', 'modules/a/up': 'loop' });
	});

	it('leaves node_modules and .git out and says so once each', async () => {
		const root = tree({
			'themes/t/t.theme': 'code',
			'themes/t/node_modules/x/index.js': 'x',
			'themes/t/node_modules/y/index.js': 'y',
			'themes/t/.git/HEAD': 'ref'
		});
		const plan = await planArchive(host(), {
			base: root,
			paths: ['themes'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({ 'themes/t/t.theme': 'code' });
		expect(skippedAt(plan)).toEqual({
			'themes/t/.git': 'vendored',
			'themes/t/node_modules': 'vendored'
		});
	});

	it('reports a node_modules that is itself a link', async () => {
		const root = tree(
			{ 'store/x/index.js': 'x', 'themes/t/t.theme': 'code' },
			{ 'themes/t/node_modules': '../../store' }
		);
		const plan = await planArchive(host(), {
			base: root,
			paths: ['themes'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({ 'themes/t/t.theme': 'code' });
		expect(skippedAt(plan)).toEqual({ 'themes/t/node_modules': 'vendored' });
	});

	it('refuses a link name that would split the listing', async () => {
		const outside = tree({ 'secret.txt': 'OUTSIDE' });
		const root = tree({ 'modules/a.module': 'code' }, { 'modules/x\n/y': outside });
		await expect(
			planArchive(host(), { base: root, paths: ['modules'], projectRoot: root })
		).rejects.toEqual(refusal('usage'));
	});

	it('handles names with spaces and refuses one it cannot exclude safely', async () => {
		const root = tree({
			'modules/my module/a b.module': 'code',
			'modules/my module/.env': 'S'
		});
		const plan = await planArchive(host(), {
			base: root,
			paths: ['modules'],
			projectRoot: root
		});
		expect(await collected(plan)).toEqual({ 'modules/my module/a b.module': 'code' });

		const bad = tree({ 'modules/a[1].key': 'S' });
		await expect(
			planArchive(host(), { base: bad, paths: ['modules'], projectRoot: bad })
		).rejects.toEqual(refusal('usage'));
	});

	it('drops a path the host does not have without calling it skipped', async () => {
		const root = tree({ 'modules/a.module': 'code' });
		const plan = await planArchive(host(), {
			base: root,
			paths: ['modules', 'themes'],
			projectRoot: root
		});
		expect(plan.paths).toEqual(['modules']);
		expect(plan.skipped).toEqual([]);
	});
});

describe('planCodeArchive', () => {
	it('takes a composer project code, lock and site folders, never vendor or settings', async () => {
		const root = tree({
			'composer.json': '{}',
			'composer.lock': '{}',
			'vendor/autoload.php': 'vendor',
			'web/core/lib.php': 'core',
			'web/modules/custom/a/a.module': 'a',
			'web/sites/all/modules/b/b.module': 'b',
			'web/sites/shop/themes/c/c.theme': 'c',
			'web/sites/shop/settings.php': 'SECRET',
			'web/sites/shop/files/d.txt': 'upload'
		});
		const plan = await planCodeArchive(
			host(),
			{ docroot: `${root}/web`, composerRoot: root, siteDirs: ['shop'] },
			{ gzip: true }
		);
		expect(Object.keys(await collected(plan)).sort()).toEqual([
			'composer.json',
			'composer.lock',
			'web/modules/custom/a/a.module',
			'web/sites/all/modules/b/b.module',
			'web/sites/shop/themes/c/c.theme'
		]);
	});
});

describe('a name that is not valid UTF-8', () => {
	// macos cannot create such a name, so the listing is given as a decoded transport returns it
	it('fails the plan instead of excluding a name that matches nothing', async () => {
		const answer = (stdout: string) => ({ code: 0, stdout, stderr: '' });
		const transport: Transport = {
			...host(),
			exec: async (command) => {
				if (command.startsWith('readlink')) return answer(`${command.split(' ').at(-1)}\n`);
				if (command.includes('-type l')) return answer('/site/modules/bad\uFFFD\0');
				return answer(command.includes('-type d') ? '/site/modules\n' : '');
			}
		};
		await expect(
			planArchive(transport, { base: '/site', paths: ['modules'], projectRoot: '/site' })
		).rejects.toThrow('cannot name');
	});
});

describe('isSecretPath', () => {
	it.each([
		'sites/default/settings.php',
		'sites/default/settings.ddev.php',
		'sites/default/settings.php.bak',
		'.env.local',
		'a/id_rsa',
		'a/cert.pem',
		'auth.json',
		'wp-config.php',
		'public_html/wp-config.php.bak',
		'configuration.php',
		'data/service-account.json',
		'config/prod-service-account.json',
		'config/my.service_account.json',
		'data/firebase-adminsdk-x7k2p-1a2b3c.json',
		'keys/gcp-credentials.json'
	])('%s is a secret', (path) => expect(isSecretPath(path)).toBe(true));

	it.each([
		'modules/a/src/settings/Form.php',
		'docs/service-accounts.md',
		'config/service-account.info.yml',
		'modules/a/settings_form.php',
		'a/id_rsa.pub',
		'vendor/composer/ca-bundle/res/cacert.pem',
		'vendor/stripe/data/ca-certificates.pem',
		'vendor/x/certs/root-ca.pem',
		'libraries/x/cacert.pem',
		'vendor/a/settings.example.php',
		'web/modules/contrib/a/settings.php',
		'components/com_a/configuration.php',
		'wp-config-sample.php'
	])('%s is not', (path) => expect(isSecretPath(path)).toBe(false));
});

describe('the read-only list', () => {
	it.each([
		'tar -chf /tmp/x -C /srv modules',
		'tar -chf - -C /srv --checkpoint-action=exec=id -- modules',
		'tar -chf - -C /srv --exclude=a -- ../etc',
		'find /srv -delete',
		'find /srv -type l -exec id'
	])('refuses %s', async (command) => {
		await expect(host().exec(command)).rejects.toEqual(refusal('usage'));
	});
});
