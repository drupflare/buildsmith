import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { nodeSql } from '../../src/hosts/node/sql';
import {
	assetHeadersFile,
	buildSiteDb,
	devVarLine,
	dialectOf,
	FILE_CHUNK_BYTES,
	missingLibraries,
	parseConfigOverrides,
	parseHtaccess,
	parseSettings,
	previewCommands,
	privateFilesCommand,
	publishableRootFiles,
	readOnlyTransport,
	refuseRemote,
	rootFilesCommand,
	settingsOverrides,
	trustedHosts,
	walkSiteFiles
} from '../../src/migrate/copy';
import { surveyPlan } from '../../src/migrate/survey';
import type { Transport } from '../../src/migrate/transport';
import { memoryFiles, refusal } from './helpers';

const ROOT = '/var/www/html';

/** an excerpt of the .htaccess drupal/core scaffolds, enough to exercise every stock shape */
const STOCK_HTACCESS = [
	'<FilesMatch "\\.(engine|inc|install|make|module|profile|po|sh|.*sql|theme|twig|tpl(\\.php)?|xtmpl|yml)(~|\\.sw[op]|\\.bak|\\.orig|\\.save)?$|^(\\.(?!well-known).*|Entries.*|Repository|Root|Tag|Template|composer\\.(json|lock)|web\\.config|yarn\\.lock|package\\.json)$|^#.*#$|\\.php(~|\\.sw[op]|\\.bak|\\.orig|\\.save)$">',
	'  <IfModule mod_authz_core.c>',
	'    Require all denied',
	'  </IfModule>',
	'</FilesMatch>',
	'Options -Indexes',
	'<IfModule mod_rewrite.c>',
	'  RewriteEngine on',
	'  RewriteRule ^ - [E=protossl]',
	'  RewriteCond %{HTTPS} on',
	'  RewriteRule ^ - [E=protossl:s]',
	'  RewriteRule "/\\.|^\\.(?!well-known/)" - [F]',
	'  # RewriteRule ^ http%{ENV:protossl}://www.%{HTTP_HOST}%{REQUEST_URI} [L,R=301]',
	'  RewriteCond %{REQUEST_FILENAME} !-f',
	'  RewriteCond %{REQUEST_FILENAME} !-d',
	'  RewriteCond %{REQUEST_URI} !=/favicon.ico',
	'  RewriteRule ^ index.php [L]',
	'</IfModule>',
	'<IfModule mod_headers.c>',
	'  Header always set X-Content-Type-Options nosniff',
	'</IfModule>'
].join('\n');

/** wrangler's bundled dotenv 16.3.1 value handling, which is what reads .dev.vars */
function wranglerDotenv(src: string): Record<string, string> {
	const LINE =
		/(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;
	const obj: Record<string, string> = {};
	for (const m of src.matchAll(LINE)) {
		let value = (m[2] ?? '').trim();
		const quote = value[0];
		value = value.replace(/^(['"`])([\s\S]*)\1$/gm, '$2');
		if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
		obj[m[1]!] = value;
	}
	return obj;
}

/** a transport that records every command it is sent */
function recording() {
	const calls: string[] = [];
	const transport: Transport = {
		label: 'fake',
		async exec(command) {
			calls.push(command);
			return { code: 0, stdout: '', stderr: '' };
		},
		async download(command) {
			calls.push(command);
			return { code: 0, stderr: '', bytes: 0 };
		}
	};
	return { transport, calls };
}

describe('the read-only allow-list', () => {
	it('passes every command preview can send, for any valid root', () => {
		for (const root of ['/var/www/html', '/srv/drupal/web', '/opt/site-1.2_x']) {
			for (const command of previewCommands(root)) {
				expect(refuseRemote(command), command).toBeNull();
			}
		}
		// the survey plan is a subset, so a command added there is covered the day it lands
		expect(previewCommands(ROOT)).toEqual(
			expect.arrayContaining(surveyPlan(ROOT).map((s) => s.command))
		);
	});

	it.each([
		['rm -rf /var/www/html'],
		['cd /var/www/html && rm settings.php'],
		['cd /var/www/html && drush cr'],
		['cd /var/www/html && drush sql:dump --result-file=/tmp/site.sql'],
		['cd /var/www/html && drush sql:dump --gzip'],
		['cd /var/www/html && drush sql:query "DELETE FROM node"'],
		['cd /var/www/html && drush sql:query "SELECT 1; DROP TABLE node"'],
		['cd /var/www/html && drush sql:query "SELECT * INTO OUTFILE \'/tmp/x\' FROM users"'],
		['cd /var/www/html && drush sql:query "SELECT $(id)"'],
		['php -v > /tmp/out'],
		['php -r "unlink(1);"'],
		['tar -cf /tmp/files.tar -C /var/www/html/sites/default files'],
		['tar -xf - -C /var/www/html'],
		['tar -cf - -C /var/www/html -- --checkpoint-action=exec=sh'],
		['tar -cf - -C /var/www/html -- -n'],
		['tar -cf - -C /var/www/html -- ..'],
		['find /var/www/html -type f -delete'],
		['cat /etc/passwd | wc -l'],
		['du -sk /var/www/html; rm -rf /'],
		['php -v & rm x'],
		['php -v || rm x'],
		['echo `id`'],
		["php -m 'x'"],
		['du -sk /var/www/html\nrm x'],
		['du -sk ../etc'],
		['']
	])('refuses %j', (command) => {
		expect(refuseRemote(command)).not.toBeNull();
	});

	it('refuses before the host sees anything', async () => {
		const { transport, calls } = recording();
		const guarded = readOnlyTransport(transport);
		await expect(guarded.exec('rm -rf /')).rejects.toThrow(refusal('usage'));
		await expect(guarded.download('drush sql:dump --result-file=/x', '/tmp/x')).rejects.toThrow(
			refusal('usage')
		);
		expect(calls).toEqual([]);
		await guarded.exec('php -v');
		expect(calls).toEqual(['php -v']);
	});
});

describe('dialectOf', () => {
	it('maps every driver drush reports that has a converter, and nothing else', () => {
		expect(dialectOf('mysql')).toBe('mysql');
		expect(dialectOf('mariadb')).toBe('mysql');
		expect(dialectOf('pgsql')).toBe('pgsql');
		expect(dialectOf('sqlite')).toBe('sqlite');
		expect(dialectOf('sqlsrv')).toBeNull();
		expect(dialectOf(null)).toBeNull();
	});
});

describe('the tar commands', () => {
	it('resolves a private path relative to the Drupal root, as settings.php usually writes it', () => {
		expect(privateFilesCommand('/var/www/html', '../private')).toBe(
			'tar -cf - -C /var/www -- private'
		);
		expect(privateFilesCommand('/var/www/html', '/srv/private-files')).toBe(
			'tar -cf - -C /srv -- private-files'
		);
	});

	it('refuses a path it cannot stream safely rather than quoting it into a command', () => {
		expect(privateFilesCommand('/var/www/html', '/srv/my files')).toBeNull();
		expect(privateFilesCommand('/var/www/html', '/srv/x;rm')).toBeNull();
		expect(privateFilesCommand('/var/www/html', '/srv/-rf')).toBeNull();
	});

	it('ends the flags before the root file names', () => {
		const command = rootFilesCommand(ROOT, ['ads.txt', 'robots.txt']);
		expect(command).toBe(`tar -cf - -C ${ROOT} -- ads.txt robots.txt`);
		expect(refuseRemote(command)).toBeNull();
	});
});

describe('missingLibraries', () => {
	it('names the libraries the duplicate lacks, never a Drupal extension or core', () => {
		const source = JSON.stringify({
			packages: [
				{ name: 'drupal/core', version: '11.2.0', type: 'drupal-core' },
				{ name: 'drupal/pathauto', version: '1.13.0', type: 'drupal-module' },
				{ name: 'stripe/stripe-php', version: 'v13.0.0', type: 'library' },
				{ name: 'symfony/http-foundation', version: 'v7.4.0', type: 'library' },
				{ name: 'composer/installers', version: 'v2.3.0', type: 'composer-plugin' },
				{ name: 'drupal/core-recommended', version: '11.2.0', type: 'metapackage' }
			]
		});
		const worker = JSON.stringify({
			packages: [{ name: 'symfony/http-foundation', version: 'v7.4.1', type: 'library' }]
		});
		expect(missingLibraries(source, worker)).toEqual([
			{ name: 'stripe/stripe-php', version: 'v13.0.0' }
		]);
		expect(missingLibraries('not json', worker)).toEqual([]);
	});

	it('leaves out drush and everything reachable only through it', () => {
		const source = JSON.stringify({
			packages: [
				{
					name: 'drush/drush',
					version: '13.0.0',
					type: 'library',
					require: { 'psy/psysh': '*', 'league/container': '*' }
				},
				{
					name: 'psy/psysh',
					version: 'v0.12.0',
					type: 'library',
					require: { 'nikic/php-parser': '*' }
				},
				{ name: 'nikic/php-parser', version: 'v5.0.0', type: 'library' },
				{ name: 'league/container', version: '4.2.0', type: 'library' },
				{
					name: 'stripe/stripe-php',
					version: 'v13.0.0',
					type: 'library',
					require: { 'league/container': '*' }
				}
			]
		});
		// league/container stays because a runtime package needs it too
		expect(missingLibraries(source, '{}').map((m) => m.name)).toEqual([
			'league/container',
			'stripe/stripe-php'
		]);
	});
});

describe('module settings', () => {
	it('carries a dotted module key with a literal value, the way earth-app sets mantle2.cloud_endpoint', () => {
		const found = settingsOverrides(
			parseSettings(
				[
					"$settings['mantle2.cloud_endpoint'] = 'https://cloud.earth-app.com';",
					"$settings['hash_salt'] = 'abc';",
					"$settings['redis.connection']['host'] = '127.0.0.1';",
					"$settings['trusted_host_patterns'] = ['^a$'];",
					"$settings['mymodule.limit'] = 12;"
				].join('\n')
			)
		);
		expect(found).toEqual({
			settings: {
				'mantle2.cloud_endpoint': 'https://cloud.earth-app.com',
				'mymodule.limit': 12
			},
			expressions: []
		});
	});

	it('names a key set by expression, and lets a later assignment win', () => {
		const found = settingsOverrides(
			parseSettings(
				[
					"$settings['a.b'] = 'one';",
					"$settings['a.b'] = 'two';",
					"$settings['c.d'] = getenv('D');",
					"$settings['e.f'] = getenv('F');",
					"$settings['e.f'] = 'literal';"
				].join('\n')
			)
		);
		expect(found).toEqual({
			settings: { 'a.b': 'two', 'e.f': 'literal' },
			expressions: ['c.d']
		});
	});
});

describe('settings overrides and root files', () => {
	it('carries literal $config overrides nested, and names the ones set by expression', () => {
		const php = [
			'<?php',
			"$databases['default']['default'] = ['password' => 'db-secret'];",
			"$config['system.site']['name'] = 'Agency Portal';",
			"$config['smtp.settings']['smtp_password'] = \"s3cr\\\"et\";",
			"$config['system.performance']['css']['preprocess'] = TRUE;",
			"$config['system.logging']['error_level'] = 'hide'; // prod",
			"$config['stripe.settings']['secret'] = getenv('STRIPE_SECRET');",
			"$settings['hash_salt'] = 'not-config';"
		].join('\n');
		const got = parseConfigOverrides(php);
		expect(got.config).toEqual({
			'system.site': { name: 'Agency Portal' },
			'smtp.settings': { smtp_password: 's3cr"et' },
			'system.performance': { css: { preprocess: true } },
			'system.logging': { error_level: 'hide' }
		});
		expect(got.expressions).toEqual(['stripe.settings.secret']);
		// the database credential and $settings never ride along
		expect(JSON.stringify(got)).not.toContain('db-secret');
		expect(JSON.stringify(got)).not.toContain('not-config');
	});

	it('does not reach a prototype through a key from the source file', () => {
		const got = parseConfigOverrides("$config['__proto__']['polluted'] = 'x';");
		expect(Object.getPrototypeOf(got.config)).toBeNull();
		expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
	});

	it('publishes only static types from the docroot, never scaffold or a leaked backup', () => {
		const listing = [
			'/var/www/html/index.php',
			'/var/www/html/.htaccess',
			'/var/www/html/robots.txt',
			'/var/www/html/README.md',
			'/var/www/html/google0123abcd.html',
			'/var/www/html/ads.txt',
			'/var/www/html/favicon.ico',
			'/var/www/html/backup.sql',
			'/var/www/html/.env',
			'/var/www/html/-rf.txt',
			'/var/www/html/site.webmanifest'
		].join('\n');
		expect(publishableRootFiles(listing, '/var/www/html')).toEqual([
			'ads.txt',
			'favicon.ico',
			'google0123abcd.html',
			'robots.txt',
			'site.webmanifest'
		]);
	});
});

describe('trustedHosts', () => {
	it('reads the array form, the push form and both escapes, and separates the wildcards', () => {
		const php = [
			"$settings['trusted_host_patterns'] = array(",
			"  '^example\\.org$',",
			'  "^www\\\\.example\\\\.org$",',
			"  '^.+\\.example\\.org$',",
			');',
			"$settings['trusted_host_patterns'][] = '^my-site\\.example\\.net$';"
		].join('\n');
		expect(trustedHosts(php)).toEqual({
			hosts: ['example.org', 'www.example.org', 'my-site.example.net'],
			patterns: ['^.+\\.example\\.org$']
		});
	});

	it('finds nothing in a settings file without the setting', () => {
		expect(trustedHosts("<?php\n$settings['hash_salt'] = 'x';")).toEqual({
			hosts: [],
			patterns: []
		});
	});
});

describe('buildSiteDb', () => {
	it('replays the dump and stores each file in chunks the worker reassembles by seq', () => {
		const db = new DatabaseSync(':memory:');
		const big = new Uint8Array(FILE_CHUNK_BYTES * 2 + 7).map((_, i) => i % 251);
		const report = buildSiteDb(
			nodeSql(db),
			'CREATE TABLE node (nid INTEGER); INSERT INTO node VALUES (1), (2);' +
				'CREATE TABLE file_managed (fid INTEGER); INSERT INTO file_managed VALUES (1);',
			[
				{ rel: 'photo.jpg', bytes: big },
				{ rel: 'empty.txt', bytes: new Uint8Array(0) }
			],
			1_000
		);
		expect(report).toMatchObject({
			nodes: 2,
			fileRows: 1,
			filesStored: 2,
			fileBytes: big.length
		});

		const meta = db
			.prepare("SELECT size, mime, chunks FROM cfw_file WHERE uri = 'public://photo.jpg'")
			.get();
		expect(meta).toEqual({ size: big.length, mime: 'image/jpeg', chunks: 3 });
		const chunks = db
			.prepare(
				"SELECT bytes FROM cfw_file_chunk WHERE uri = 'public://photo.jpg' ORDER BY seq"
			)
			.all() as { bytes: Uint8Array }[];
		expect(Buffer.concat(chunks.map((c) => c.bytes))).toEqual(Buffer.from(big));
		// an empty file is one empty chunk, which is what the worker's own reader expects
		expect(
			db.prepare("SELECT chunks FROM cfw_file WHERE uri = 'public://empty.txt'").get()
		).toEqual({
			chunks: 1
		});
	});
});

describe('walkSiteFiles', () => {
	it('skips the trees Drupal regenerates', () => {
		const files = memoryFiles({
			'/f/a.png': 'x',
			'/f/inline/b.pdf': 'y',
			'/f/styles/thumbnail/a.png': 'z',
			'/f/css/c.css': 'z',
			'/f/php/twig/t.php': 'z',
			'/f/.htaccess': 'Deny from all',
			'/f/inline/.htaccess': 'Options -Indexes'
		});
		expect(walkSiteFiles(files, '/f')).toEqual(['a.png', 'inline/b.pdf']);
	});

	it('leaves out a directory whose .htaccess denies every request, and names it', () => {
		const files = memoryFiles({
			'/f/a.png': 'x',
			'/f/config_abc/sync/.htaccess':
				'<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>',
			'/f/config_abc/sync/system.site.yml': 'name: secret',
			'/f/legacy/.htaccess': 'Deny from all',
			'/f/legacy/old.txt': 'x',
			'/f/open/.htaccess': 'Options -Indexes',
			'/f/open/c.pdf': 'x'
		});
		const protectedDirs: string[] = [];
		expect(walkSiteFiles(files, '/f', '', protectedDirs)).toEqual(['a.png', 'open/c.pdf']);
		expect(protectedDirs.sort()).toEqual(['config_abc/sync', 'legacy']);
	});
});

describe('parseHtaccess', () => {
	it('finds nothing in the stock file, so a site that never edited it carries no rules', () => {
		expect(parseHtaccess(STOCK_HTACCESS, STOCK_HTACCESS)).toEqual({
			redirects: [],
			headers: [],
			unparsed: []
		});
	});

	it('translates unconditional redirects and headers into the worker lever shapes', () => {
		const rules = parseHtaccess(
			[
				STOCK_HTACCESS.replace(
					'RewriteEngine on',
					[
						'RewriteEngine on',
						'RewriteRule ^old-page$ /new-page [R=301,L]',
						'RewriteRule ^blog/(.*)$ /news/$1 [R=301,L]',
						'RewriteRule ^legacy\\.php$ home [R,L]',
						'RewriteRule ^trailing/?$ /t [R=308]'
					].join('\n')
				),
				'Redirect 301 /about-us /about',
				'RedirectPermanent /team/ /people/',
				'RedirectMatch 302 ^/promo$ https://shop.example.com/sale',
				'Header always set X-Frame-Options "SAMEORIGIN"',
				'Header set Cache-Control "no-cache"'
			].join('\n'),
			STOCK_HTACCESS
		);
		expect(rules.redirects).toEqual([
			{ from: '/old-page', to: '/new-page', status: 301 },
			{ from: '/blog/*', to: '/news/*', status: 301 },
			{ from: '/legacy.php', to: '/home', status: 302 },
			{ from: '/trailing', to: '/t', status: 308 },
			{ from: '/about-us', to: '/about', status: 301 },
			{ from: '/about-us/*', to: '/about/*', status: 301 },
			{ from: '/team', to: '/people/', status: 301 },
			{ from: '/team/*', to: '/people/*', status: 301 },
			{ from: '/promo', to: 'https://shop.example.com/sale', status: 302 }
		]);
		expect(rules.headers).toEqual([
			{ path: '/*', set: { 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'no-cache' } }
		]);
		expect(rules.unparsed).toEqual([]);
	});

	it('reports what the worker cannot express, verbatim and with its conditions', () => {
		const rules = parseHtaccess(
			[
				'RewriteCond %{HTTP_HOST} ^example\\.com$ [NC]',
				'RewriteRule ^ https://www.example.com%{REQUEST_URI} [L,R=301]',
				'RewriteRule ^old$ /new [R=301]',
				'RewriteRule ^app/(.*)$ /index.php?q=$1 [L,QSA]',
				'RewriteRule ^(a|b)$ /c [R=301]',
				'RedirectMatch 301 ^/p/([0-9]+)$ /post/$1',
				'Redirect gone /retired',
				'Redirect 303 /see /other',
				'Header set Set-Cookie "a=b"',
				'Header set X-Env "1" env=prod',
				'Header unset Server',
				'<FilesMatch "\\.pdf$">',
				'  <IfModule mod_headers.c>',
				'    Header set X-Robots-Tag "noindex"',
				'  </IfModule>',
				'</FilesMatch>',
				'ErrorDocument 404 /404.html'
			].join('\n')
		);
		expect(rules.redirects).toEqual([{ from: '/old', to: '/new', status: 301 }]);
		expect(rules.headers).toEqual([]);
		expect(rules.unparsed).toEqual([
			'RewriteCond %{HTTP_HOST} ^example\\.com$ [NC]\nRewriteRule ^ https://www.example.com%{REQUEST_URI} [L,R=301]',
			'RewriteRule ^app/(.*)$ /index.php?q=$1 [L,QSA]',
			'RewriteRule ^(a|b)$ /c [R=301]',
			'RedirectMatch 301 ^/p/([0-9]+)$ /post/$1',
			'Redirect gone /retired',
			'Redirect 303 /see /other',
			'Header set Set-Cookie "a=b"',
			'Header set X-Env "1" env=prod',
			'Header unset Server',
			'<FilesMatch "\\.pdf$">\n<IfModule mod_headers.c>\nHeader set X-Robots-Tag "noindex"\n</IfModule>\n</FilesMatch>',
			'ErrorDocument 404 /404.html'
		]);
	});

	it('keeps the worker ceiling and reports the rules past it', () => {
		const lines = Array.from({ length: 102 }, (_, i) => `RewriteRule ^p${i}$ /q${i} [R=301]`);
		const rules = parseHtaccess(lines.join('\n'));
		expect(rules.redirects).toHaveLength(100);
		expect(rules.unparsed).toEqual([
			'past the 100-rule limit: /p100 -> /q100',
			'past the 100-rule limit: /p101 -> /q101'
		]);
	});

	it('joins a line continued with a backslash', () => {
		expect(parseHtaccess('Redirect 301 \\\n  /a /b').redirects[0]).toEqual({
			from: '/a',
			to: '/b',
			status: 301
		});
	});
});

describe('assetHeadersFile', () => {
	it('writes the headers in the asset layer _headers format', () => {
		expect(assetHeadersFile([{ path: '/*', set: { A: '1', 'B-C': 'x y' } }])).toBe(
			'/*\n  A: 1\n  B-C: x y\n'
		);
	});
});

describe('devVarLine', () => {
	it('round-trips a JSON value through the dotenv wrangler reads, quotes and apostrophes included', () => {
		const value = JSON.stringify({ 'system.site': { name: 'Bob\'s "site"\nline' } });
		const line = devVarLine('DRUPAL_CONFIG', value);
		expect(JSON.parse(wranglerDotenv(line)['DRUPAL_CONFIG']!)).toEqual(JSON.parse(value));
	});

	it('the old double-quoted form corrupted that same value, which is why it changed', () => {
		const value = JSON.stringify({ a: 'x"y' });
		expect(() =>
			JSON.parse(wranglerDotenv(`DRUPAL_CONFIG=${JSON.stringify(value)}`)['DRUPAL_CONFIG']!)
		).toThrow();
	});

	it('writes a plain value in single quotes, and in double quotes when it holds one', () => {
		expect(devVarLine('REDIS_URL', 'redis://h:6379')).toBe("REDIS_URL='redis://h:6379'");
		expect(wranglerDotenv(devVarLine('X', "it's"))['X']).toBe("it's");
	});

	it('refuses a value no quoting can carry', () => {
		expect(() => devVarLine('X', `it's "both"`)).toThrow(/cannot be written/);
		expect(() => devVarLine('X', `it's "both"`)).toThrow(refusal('settings'));
	});
});
