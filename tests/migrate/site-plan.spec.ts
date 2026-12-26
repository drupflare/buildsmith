import { describe, expect, it } from 'vitest';
import { planSites } from '../../src/migrate/site-plan';
import type { CommandResult, Transport } from '../../src/migrate/transport';

const DOCROOT = '/opt/drupal/web';
const UUID = {
	'site-a': 'aaaaaaaa-0000-4000-8000-000000000001',
	'site-b': 'bbbbbbbb-0000-4000-8000-000000000002'
};

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });
const row = (uuid: string) => `a:2:{s:4:"uuid";s:36:"${uuid}";s:4:"name";s:1:"x";}`;
const settings = (db: string) =>
	`<?php\n$databases['default']['default'] = array (\n  'database' => '${db}',\n  'driver' => 'mysql',\n  'host' => 'mysql',\n  'prefix' => '',\n);\n`;
const siteRow = (site: string) =>
	`/opt/drupal/vendor/bin/drush --root=${DOCROOT} --uri=http://${site}.localhost sql:query "SELECT data FROM config WHERE name = 'system.site'"`;

// one vhost naming no host, a symlinked root, two sites and an alias of the first
function source(over: Record<string, CommandResult> = {}): Transport {
	const answers: Record<string, CommandResult> = {
		'id -u': ok('33\n'),
		'ls /etc/apache2/sites-enabled': ok('000-default.conf\n'),
		'cat /etc/apache2/sites-enabled/000-default.conf': ok(
			'<VirtualHost *:80>\n\tDocumentRoot /var/www/html\n</VirtualHost>\n'
		),
		'readlink -f /var/www/html': ok(`${DOCROOT}\n`),
		[`find ${DOCROOT} -maxdepth 1 -type f`]: ok(
			['index.php', 'autoload.php', 'update.php'].map((n) => `${DOCROOT}/${n}`).join('\n')
		),
		'ls /opt/drupal/vendor/bin': ok('drush\n'),
		[`ls ${DOCROOT}/sites`]: ok('default\nsite-a\nsite-b\nsites.php\n'),
		[`cat ${DOCROOT}/sites/sites.php`]: ok(
			"<?php\n$sites['site-a.localhost'] = 'site-a';\n$sites['alias-a.localhost'] = 'site-a';\n$sites['site-b.localhost'] = 'site-b';\n"
		),
		[`cat ${DOCROOT}/sites/site-a/settings.php`]: ok(settings('site_a')),
		[`cat ${DOCROOT}/sites/site-b/settings.php`]: ok(settings('site_b')),
		[siteRow('site-a')]: ok(row(UUID['site-a'])),
		[siteRow('site-b')]: ok(row(UUID['site-b'])),
		...over
	};
	return {
		label: 'fixture',
		async exec(command) {
			return answers[command] ?? { code: 2, stdout: '', stderr: 'No such file or directory' };
		},
		async download() {
			throw new Error('planning downloads nothing');
		}
	};
}

const options = {
	host: 'deploy@old.example',
	destination: {
		organisation: 'org-1',
		plane: 'managed',
		account: 'account-1',
		environment: 'production',
		label: 'site'
	}
};

describe('planSites', () => {
	it('gives each site one destination and lists an alias with its site', async () => {
		const { plan, layouts } = await planSites(source(), options);

		expect(plan.sites.map((s) => [s.siteDir, s.host, s.uuid])).toEqual([
			['site-a', 'site-a.localhost', UUID['site-a']],
			['site-b', 'site-b.localhost', UUID['site-b']]
		]);
		expect(plan.sites[0]!.aliases).toEqual(['alias-a.localhost']);
		expect(plan.sites[0]!.worker).toMatch(/^site-[0-9a-f]{8}$/);
		expect(plan.sites[0]!.worker).not.toBe(plan.sites[1]!.worker);
		expect(layouts.size).toBe(2);
	});

	it('names the same sites the same way for one owner and differently for another', async () => {
		const first = await planSites(source(), options);
		const again = await planSites(source(), options);
		const other = await planSites(source(), {
			...options,
			destination: { ...options.destination, organisation: 'org-2' }
		});

		expect(again.plan).toEqual(first.plan);
		expect(other.plan.sites[0]!.worker).not.toBe(first.plan.sites[0]!.worker);
		expect(other.plan.sites[0]!.digest).toBe(first.plan.sites[0]!.digest);
	});

	it('stops on an empty database before anything is planned', async () => {
		const empty = source({ [siteRow('site-b')]: { code: 1, stdout: '', stderr: 'no table' } });

		await expect(planSites(empty, options)).rejects.toMatchObject({
			detail: { kind: 'finding', reason: 'empty-source' }
		});
	});
});
