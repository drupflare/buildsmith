import { describe, expect, it } from 'vitest';
import { phpbbInstallConfig } from '../../../src/cms/phpbb';

const SITE = { name: 'Board', description: 'a board', adminName: 'admin', adminEmail: 'a@b.test' };
const DATABASE = { host: 'bridge', port: 3307, name: 'phpbb', user: 'bridge', prefix: 'phpbb_' };

describe('phpbbInstallConfig', () => {
	it('nests the installer keys and quotes every string', () => {
		const yaml = phpbbInstallConfig(SITE, DATABASE, { adminPassword: 'ap', dbPassword: 'dp' });
		expect(yaml).toContain('installer:\n  admin:\n    name: "admin"\n    password: "ap"\n');
		expect(yaml).toContain('    dbms: "mysqli"\n');
		expect(yaml).toContain('    dbport: "3307"\n');
		expect(yaml).toContain(
			'    dbpasswd: "dp"\n    dbname: "phpbb"\n    table_prefix: "phpbb_"\n'
		);
	});

	it('escapes a password with quotes and backslashes', () => {
		const yaml = phpbbInstallConfig(SITE, DATABASE, {
			adminPassword: 'a"b\\c',
			dbPassword: 'x'
		});
		expect(yaml).toContain('    password: "a\\"b\\\\c"\n');
	});

	it('writes an empty description as a space, which phpbb accepts', () => {
		const yaml = phpbbInstallConfig({ ...SITE, description: '' }, DATABASE, {
			adminPassword: 'a',
			dbPassword: 'd'
		});
		expect(yaml).toContain('    description: " "\n');
	});

	it('defaults the port to 3306 and the language to en', () => {
		const yaml = phpbbInstallConfig(
			SITE,
			{ ...DATABASE, port: undefined },
			{ adminPassword: 'a', dbPassword: 'd' }
		);
		expect(yaml).toContain('    dbport: "3306"\n');
		expect(yaml).toContain('    lang: "en"\n');
	});
});
