import { describe, expect, it } from 'vitest';
import { appEntries, appPack } from '../../src/apps/pack';
import { packMember } from '../../src/bake/pack';
import { createMemoryHost } from '../../src/hosts/memory';
import { makeTree } from '../utils/tree';

describe('appEntries', () => {
	it('keeps vendor/ and the public tree, and drops VCS metadata and .env', () => {
		const paths = [
			'public/index.php',
			'vendor/autoload.php',
			'vendor/laravel/framework/src/Foo.php',
			'artisan',
			'.env',
			'.env.example',
			'.git/HEAD',
			'sub/.git/config',
			'.gitignore'
		];
		expect(appEntries(paths.map((path) => ({ path })))).toEqual(
			[
				'public/index.php',
				'vendor/autoload.php',
				'vendor/laravel/framework/src/Foo.php',
				'artisan',
				'.env.example',
				'.gitignore'
			].map((path) => ({ path }))
		);
	});

	it('drops every file that holds a secret and keeps the templates', () => {
		const secret = [
			'.env.local',
			'.env.local.php',
			'.env.prod.local',
			'.env.production',
			'.env.backup',
			'.env-old',
			'.dev.vars',
			'auth.json',
			'sub/.npmrc',
			'.git-credentials',
			'config/secrets/prod/prod.decrypt.private.php',
			'storage/oauth-private.key',
			'config/jwt/private.pem',
			'public/.htpasswd',
			'bootstrap/cache/config.php',
			'database/database.sqlite',
			'database/database.sqlite-wal',
			'var/data.db',
			'backup.sql.gz',
			'storage/logs/laravel.log',
			'storage/framework/sessions/abc',
			'storage/framework/cache/data/x',
			'var/log/prod.log',
			'storage/app/private/x.pdf',
			'storage/app/x.csv',
			'database/backup.sql',
			'backups/prod.sql.gz'
		];
		const kept = [
			'.env.example',
			'.env.dist',
			'vendor/composer/ca-bundle/res/cacert.pem',
			'vendor/some/lib/data/zones.db',
			'bootstrap/cache/packages.php',
			'storage/framework/views/a.php',
			'var/cache/prod/App_KernelProdContainer.php',
			'database/schema/mysql-schema.sql'
		];
		expect(appEntries([...secret, ...kept].map((path) => ({ path })))).toEqual(
			kept.map((path) => ({ path }))
		);
	});

	it('keeps a path that only mentions git or env in its name', () => {
		expect(
			appEntries([{ path: 'docs/git-env.md' }, { path: 'config/.environment' }])
		).toHaveLength(2);
	});
});

describe('appPack', () => {
	it('packs vendor/ and the app tree, leaves out secrets and VCS metadata, keeps comments', async () => {
		const host = createMemoryHost();
		const page = '<?php\n// front controller\n';
		const { manifest } = await makeTree(host, {
			'public/index.php': page,
			'vendor/autoload.php': '<?php\n',
			'.env': 'APP_KEY=secret',
			'.git/HEAD': 'ref: refs/heads/main',
			'composer.json': '{}'
		});
		const [bin, json] = await appPack({ tree: manifest, blobs: host.blobs }, 'app');
		const index = JSON.parse(new TextDecoder().decode(json!.bytes));
		expect(index.map((e: { p: string }) => e.p)).toEqual([
			'composer.json',
			'public/index.php',
			'vendor/autoload.php'
		]);
		const member = await packMember(index, bin!.bytes, 'public/index.php');
		expect(new TextDecoder().decode(member!)).toBe(page);
	});
});
