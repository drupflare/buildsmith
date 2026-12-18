import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isBuildsmithError } from '../../src/core/errors';
import { MAX_INCLUDE_DEPTH, resolveMake, type ResolveOptions } from '../../src/make/resolve';

function filesOf(files: Record<string, string>): ResolveOptions & { reads: string[] } {
	const reads: string[] = [];
	return {
		reads,
		read: async (path: string) => {
			reads.push(path);
			const text = files[path];
			if (text === undefined) throw new Error(`no fixture for ${path}`);
			return text;
		}
	};
}

async function codeOf(run: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await run();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe('resolveMake: format', () => {
	it('reads YAML held in a plain .make file when the content starts with ---', async () => {
		const options = filesOf({
			'drupal-org.make':
				'---\napi: "2"\ncore: 7.x\nprojects:\n  views:\n    version: "3.24"\n'
		});
		const resolved = await resolveMake('drupal-org.make', options);
		expect(resolved.projects.get('views')?.version).toBe('3.24');
	});

	it('keeps reading an INI file that starts with a comment as INI', async () => {
		const options = filesOf({ 'entry.make': '; a comment\nprojects[views][version] = 3.24\n' });
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.projects.get('views')?.version).toBe('3.24');
	});
});

describe('resolveMake: includes and merge', () => {
	it('reads includes first, so the including file wins', async () => {
		const options = filesOf({
			'entry.make': 'includes[] = base.make\nprojects[views][version] = 2.0\n',
			'base.make': 'projects[views][version] = 1.0\nprojects[admin][version] = 1.1\n'
		});
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.files).toEqual(['base.make', 'entry.make']);
		expect(resolved.projects.get('views')?.version).toBe('2.0');
		expect(resolved.projects.get('admin')?.version).toBe('1.1');
	});

	it('accumulates patches from included files and drops a repeated URL', async () => {
		const options = filesOf({
			'entry.make':
				'includes[] = base.make\nprojects[views][patch][] = https://example.test/a.patch\n',
			'base.make': 'projects[views][patch][] = https://example.test/a.patch\n'
		});
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.projects.get('views')?.patches.map((p) => p.url)).toEqual([
			'https://example.test/a.patch'
		]);
	});

	it('removes an entry when the including file sets it to null', async () => {
		const options = filesOf({
			'entry.yml': JSON.stringify({ includes: ['base.make'], projects: { cck: null } }),
			'base.make': 'projects[cck][version] = 1.0\nprojects[views][version] = 2.0\n'
		});
		const resolved = await resolveMake('entry.yml', {
			...options,
			parseYaml: (text) => JSON.parse(text)
		});
		expect([...resolved.projects.keys()]).toEqual(['views']);
	});

	it('applies defaults[projects][subdir] only where a project names none', async () => {
		const options = filesOf({
			'entry.make': [
				'defaults[projects][subdir] = contrib',
				'projects[views][version] = 1.0',
				'projects[admin][version] = 1.0',
				'projects[admin][subdir] = custom',
				''
			].join('\n')
		});
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.projects.get('views')?.subdir).toBe('contrib');
		expect(resolved.projects.get('admin')?.subdir).toBe('custom');
	});

	it('resolves a nested include relative to the file that names it', async () => {
		const options = filesOf({
			'profiles/x/drupal-org.make': 'includes[] = ../shared.make\n',
			'profiles/shared.make': 'projects[views][version] = 1.0\n'
		});
		const resolved = await resolveMake('profiles/x/drupal-org.make', options);
		expect(options.reads).toContain('profiles/shared.make');
		expect(resolved.projects.get('views')?.version).toBe('1.0');
	});

	it('reads a file with an unsupported api under the api 2 rules, with a warning', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({ 'entry.make': 'api = 3\nprojects[views][version] = 1.0\n' })
		);
		expect(resolved.api).toBe('3');
		expect(resolved.projects.get('views')?.version).toBe('1.0');
		expect(resolved.warnings).toMatchObject([
			{
				file: 'entry.make',
				line: 1,
				action: 'kept',
				reason: 'api 3 is read with the api 2 rules'
			}
		]);
	});
});

describe('resolveMake: refusals', () => {
	it('refuses an include cycle with Unsatisfiable', async () => {
		const options = filesOf({
			'a.make': 'includes[] = b.make\n',
			'b.make': 'includes[] = a.make\n'
		});
		expect(await codeOf(() => resolveMake('a.make', options))).toBe('Unsatisfiable');
	});

	it('accepts an include chain at the depth limit and refuses one past it', async () => {
		const chain = (count: number) => {
			const files: Record<string, string> = {};
			for (let i = 0; i < count; i++) {
				files[`f${i}.make`] = i + 1 < count ? `includes[] = f${i + 1}.make\n` : '';
			}
			return files;
		};
		expect(MAX_INCLUDE_DEPTH).toBe(8);
		const within = filesOf(chain(MAX_INCLUDE_DEPTH + 1));
		await expect(resolveMake('f0.make', within)).resolves.toBeDefined();
		const past = filesOf(chain(MAX_INCLUDE_DEPTH + 2));
		expect(await codeOf(() => resolveMake('f0.make', past))).toBe('Unsatisfiable');
	});

	it('refuses an absolute include with PolicyDenied', async () => {
		const options = filesOf({ 'entry.make': 'includes[] = /etc/passwd\n' });
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('refuses an include that climbs out of the project root', async () => {
		const options = filesOf({ 'entry.make': 'includes[] = ../outside.make\n' });
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('refuses a file:// include and a plain http include with PolicyDenied', async () => {
		const fileUrl = filesOf({ 'entry.make': 'includes[] = file:///tmp/x.make\n' });
		expect(await codeOf(() => resolveMake('entry.make', fileUrl))).toBe('PolicyDenied');
		const http = filesOf({ 'entry.make': 'includes[] = http://example.test/x.make\n' });
		expect(await codeOf(() => resolveMake('entry.make', http))).toBe('PolicyDenied');
	});

	it('accepts an https include by URL and reads it by that URL', async () => {
		const url = 'https://example.test/base.make';
		const options = filesOf({
			'entry.make': `includes[] = ${url}\n`,
			[url]: 'projects[views][version] = 1.0\n'
		});
		const resolved = await resolveMake('entry.make', options);
		expect(options.reads).toContain(url);
		expect(resolved.projects.get('views')?.version).toBe('1.0');
	});

	it('refuses an https include on a private or local host before reading it', async () => {
		for (const host of ['127.0.0.1', '169.254.169.254', 'localhost', 'intranet.internal']) {
			const url = `https://${host}/base.make`;
			const options = filesOf({
				'entry.make': `includes[] = ${url}\n`,
				[url]: 'projects[views][version] = 1.0\n'
			});
			expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
			expect(options.reads).not.toContain(url);
		}
	});

	it('lets the caller widen the host policy', async () => {
		const url = 'https://intranet.internal/base.make';
		const options = {
			...filesOf({
				'entry.make': `includes[] = ${url}\n`,
				[url]: 'projects[views][version] = 1.0\n'
			}),
			allowRemote: () => true
		};
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.projects.get('views')?.version).toBe('1.0');
	});

	it('refuses a relative include from a remote file', async () => {
		const url = 'https://example.test/base.make';
		const options = filesOf({
			'entry.make': `includes[] = ${url}\n`,
			[url]: 'includes[] = other.make\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('reads a plain http download and leaves the https rule to the fetch', async () => {
		const options = filesOf({
			'entry.make':
				'projects[x][download][type] = file\nprojects[x][download][url] = http://e.test/x.tgz\n'
		});
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.projects.get('x')?.download?.url).toBe('http://e.test/x.tgz');
	});

	it('refuses a file:// download and a scheme-less download with PolicyDenied', async () => {
		const fileUrl = filesOf({
			'entry.make':
				'projects[x][download][type] = file\nprojects[x][download][url] = file:///etc/x.tgz\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', fileUrl))).toBe('PolicyDenied');
		const bare = filesOf({
			'entry.make':
				'projects[x][download][type] = file\nprojects[x][download][url] = e.test/x.tgz\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', bare))).toBe('PolicyDenied');
	});

	it('refuses shell syntax in a download URL with PolicyDenied', async () => {
		const options = filesOf({
			'entry.make':
				'projects[x][download][type] = file\nprojects[x][download][url] = https://e.test/$(id).tgz\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('refuses a subdir that escapes the package with PolicyDenied', async () => {
		const options = filesOf({
			'entry.make': 'projects[x][version] = 1.0\nprojects[x][subdir] = ../../etc\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('refuses YAML that does not parse, naming the file, with Unsatisfiable', async () => {
		const options = filesOf({ 'entry.make.yml': 'projects: [unclosed\n' });
		const message = await resolveMake('entry.make.yml', options).then(
			() => '',
			(error: Error) => error.message
		);
		expect(message).toContain('entry.make.yml is not valid YAML');
		expect(await codeOf(() => resolveMake('entry.make.yml', options))).toBe('Unsatisfiable');
	});
});

describe('resolveMake: YAML', () => {
	it('reads a .make.yml with the default parser and no injection', async () => {
		const options = filesOf({
			'entry.make.yml': [
				'api: 2',
				'core: 7.x',
				'includes:',
				'  - base.make',
				'projects:',
				'  views:',
				'    version: 3.0',
				'  cck: ~',
				''
			].join('\n'),
			'base.make': 'projects[cck][version] = 1.0\nprojects[admin][version] = 1.1\n'
		});
		const resolved = await resolveMake('entry.make.yml', options);
		expect(resolved.core).toBe('7.x');
		expect(resolved.projects.get('views')?.version).toBe('3.0');
		expect([...resolved.projects.keys()]).toEqual(['admin', 'views']);
	});
});

describe('resolveMake: names are directories', () => {
	const refusedNames = ['../x', 'a/b', '..', '.', 'a\\b'];

	it('refuses an empty project name, which reads as the list form, with Unsatisfiable', async () => {
		const options = filesOf({ 'entry.make': 'projects[][version] = 1.0\n' });
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('Unsatisfiable');
	});

	it.each(refusedNames)('refuses the project name %j with PolicyDenied', async (name) => {
		const options = filesOf({ 'entry.make': `projects[${name}][version] = 1.0\n` });
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it.each(refusedNames)('refuses the library name %j with PolicyDenied', async (name) => {
		const options = filesOf({
			'entry.make': `libraries[${name}][download][type] = get\nlibraries[${name}][download][url] = https://e.test/x.zip\n`
		});
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('refuses an absolute subdir with PolicyDenied', async () => {
		const options = filesOf({
			'entry.make': 'projects[views][version] = 1.0\nprojects[views][subdir] = /etc\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('refuses a fine name combined with a subdir of .. with PolicyDenied', async () => {
		const options = filesOf({
			'entry.make': 'projects[views][version] = 1.0\nprojects[views][subdir] = ..\n'
		});
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('PolicyDenied');
	});

	it('accepts a normal name with underscores and dots', async () => {
		const options = filesOf({
			'entry.make':
				'projects[views_bulk_operations][version] = 3.0\nlibraries[jquery.bxslider][download][type] = get\nlibraries[jquery.bxslider][download][url] = https://e.test/x.zip\n'
		});
		const resolved = await resolveMake('entry.make', options);
		expect(resolved.projects.has('views_bulk_operations')).toBe(true);
		expect(resolved.libraries.has('jquery.bxslider')).toBe(true);
	});
});

describe('resolveMake: patch paths', () => {
	const PATCH_FIXTURE = join(
		dirname(fileURLToPath(import.meta.url)),
		'fixtures',
		'dkan-field-group-table.make'
	);

	it('rebases a relative patch in a project make file to a local path under the project root', async () => {
		const resolved = await resolveMake(
			'sites/all/drupal-org.make',
			filesOf({
				'sites/all/drupal-org.make':
					'projects[views][version] = 3.0\nprojects[views][patch][] = patches/views-fix.patch\nprojects[views][patch][] = ../shared/other.patch\n'
			})
		);
		expect(resolved.projects.get('views')?.patches).toEqual([
			{ url: 'local:sites/all/patches/views-fix.patch', line: 2 },
			{ url: 'local:sites/shared/other.patch', line: 3 }
		]);
		expect(resolved.warnings).toEqual([]);
	});

	it('resolves a relative patch in an included URL make file against that URL, keeping https', async () => {
		const resolved = await resolveMake('drupal-org.make', {
			...filesOf({
				'drupal-org.make': 'includes[] = https://example.test/lib/base.make\n',
				'https://example.test/lib/base.make':
					'projects[views][version] = 3.0\nprojects[views][patch][] = patches/a.patch\n'
			})
		});
		expect(resolved.projects.get('views')?.patches.map((patch) => patch.url)).toEqual([
			'https://example.test/lib/patches/a.patch'
		]);
	});

	it('refuses a relative patch that climbs out of the project root, with PolicyDenied', async () => {
		const options = filesOf({
			'sites/all/drupal-org.make': 'projects[views][patch][] = ../../../evil.patch\n'
		});
		expect(await codeOf(() => resolveMake('sites/all/drupal-org.make', options))).toBe(
			'PolicyDenied'
		);
	});

	it('refuses an absolute patch path in a project make file, with PolicyDenied', async () => {
		const options = filesOf({
			'drupal-org.make': 'projects[views][patch][] = /etc/evil.patch\n'
		});
		expect(await codeOf(() => resolveMake('drupal-org.make', options))).toBe('PolicyDenied');
	});

	it('skips a patch with a scheme other than http or https, with a warning naming its line', async () => {
		const resolved = await resolveMake(
			'drupal-org.make',
			filesOf({
				'drupal-org.make':
					'projects[views][version] = 3.0\nprojects[views][patch][] = ftp://example.test/x.patch\n'
			})
		);
		expect(resolved.projects.get('views')?.patches).toEqual([]);
		expect(resolved.warnings).toEqual([
			{
				file: 'drupal-org.make',
				line: 2,
				text: 'ftp://example.test/x.patch',
				action: 'skipped',
				reason: 'patch ftp://example.test/x.patch of views uses a scheme other than http or https'
			}
		]);
	});

	it('reads the DKAN field_group_table patch paths: a relative one local, the https ones kept', async () => {
		const resolved = await resolveMake(
			'drupal-org.make',
			filesOf({ 'drupal-org.make': readFileSync(PATCH_FIXTURE, 'utf8') })
		);
		expect(resolved.projects.get('field_group_table')?.patches).toEqual([
			{
				key: '1',
				url: 'local:patches/field_group_table_accessibilty.patch'
			},
			{
				key: '2887897',
				url: 'https://www.drupal.org/files/issues/added_missing_isset_calls-2887897-2.patch'
			},
			{
				key: '3016830',
				url: 'https://www.drupal.org/files/issues/2018-11-28/undefined-index-classes-3016830-0.patch'
			}
		]);
	});
});

describe('resolveMake: format is read from the content', () => {
	const INCLUDE =
		'https://raw.githubusercontent.com/GetDKAN/open_data_schema_map/7.x-2.7/open_data_schema_map.make';
	const FIXTURE = join(
		dirname(fileURLToPath(import.meta.url)),
		'fixtures',
		'dkan-open-data-schema-map.make'
	);

	it('reads the DKAN open_data_schema_map include, YAML under a .make name with no leading ---', async () => {
		const entry = `---\napi: '2'\ncore: 7.x\nincludes:\n- ${INCLUDE}\n`;
		const resolved = await resolveMake('drupal-org.make', {
			read: async (path: string) => {
				if (path === INCLUDE) return readFileSync(FIXTURE, 'utf8');
				if (path === 'drupal-org.make') return entry;
				throw new Error(`no fixture for ${path}`);
			}
		});
		expect(resolved.files).toEqual([INCLUDE, 'drupal-org.make']);
		expect(resolved.projects.get('fast_token_browser')?.version).toBe('1.5');
		expect(resolved.libraries.get('json-schema')?.download?.tag).toBe('5.2.7');
		expect(resolved.warnings).toEqual([]);
	});

	it('reads key: value YAML with no leading --- as YAML', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({ 'entry.make': 'core: 7.x\nprojects:\n  views:\n    version: "1.0"\n' })
		);
		expect(resolved.projects.get('views')?.version).toBe('1.0');
	});

	it('reads an INI file whose first line is a comment as INI', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({
				'entry.make': '# a note\n; another\napi = 2\nprojects[views][version] = 1.0\n'
			})
		);
		expect(resolved.projects.get('views')?.version).toBe('1.0');
	});

	it('reads an INI file whose first line has a URL with a colon in its value as INI', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({
				'entry.make':
					'projects[x][download][url] = https://git.example.test:8443/acme/x.git\nprojects[x][download][type] = git\nprojects[x][download][tag] = 1.0\n'
			})
		);
		expect(resolved.projects.get('x')?.download?.url).toBe(
			'https://git.example.test:8443/acme/x.git'
		);
		expect(resolved.projects.get('x')?.download?.tag).toBe('1.0');
	});
});

describe('resolveMake: repairs and skips', () => {
	it('repairs a typo in a key and records one warning', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({ 'entry.make': 'core = 7.x\nprojects[svc]download][branch] = 7.x-2.x\n' })
		);
		expect(resolved.warnings).toMatchObject([
			{ file: 'entry.make', line: 2, action: 'repaired' }
		]);
		expect(resolved.projects.get('svc')?.download?.branch).toBe('7.x-2.x');
	});

	it('collects warnings from every file in merge order, included files first', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({
				'entry.make':
					'includes[] = base.make\nprojects[b][version] = 2.0\nprojects[b][version] = 2.1\n',
				'base.make': 'projects[a]version] = 1.0\n'
			})
		);
		expect(resolved.warnings.map((warning) => warning.file)).toEqual([
			'base.make',
			'entry.make'
		]);
		expect(resolved.projects.get('a')?.version).toBe('1.0');
		expect(resolved.projects.get('b')?.version).toBe('2.1');
	});

	it('returns no warnings for a clean file', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({ 'entry.make': 'projects[views][version] = 1.0\n' })
		);
		expect(resolved.warnings).toEqual([]);
	});

	it('still throws when a file yields no entries at all', async () => {
		const options = filesOf({ 'entry.make': 'nonsense\n' });
		expect(await codeOf(() => resolveMake('entry.make', options))).toBe('Unsatisfiable');
	});
});
