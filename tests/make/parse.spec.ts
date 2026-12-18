import { describe, expect, it } from 'vitest';
import { isBuildsmithError } from '../../src/core/errors';
import { parseMakeIni, parseMakeYaml, type MakeEntry } from '../../src/make/parse';

const INI = `; a comment
api = 2
core = 7.x

defaults[projects][subdir] = contrib
projects[views][version] = 3.0-alpha2
projects[admin][version] = "2.0-beta3" ; trailing comment
projects[admin][patch][1334804] = http://drupal.org/files/a.patch
projects[navbar][version] = 1.x-dev
projects[navbar][download][type] = git
projects[navbar][download][revision] = 455f81d
projects[navbar][download][branch] = 7.x-1.x
projects[navbar][patch][] = https://example.test/one.patch
projects[navbar][patch][] = https://example.test/two.patch
projects[cck][download][type] = 'git'
libraries[backbone][download][type] = get
libraries[backbone][download][url] = https://example.test/backbone.tar.gz
includes[] = extra.make
`;

/** The same content as a YAML parser returns it. */
const YAML = {
	api: '2',
	core: '7.x',
	includes: ['extra.make'],
	defaults: { projects: { subdir: 'contrib' } },
	projects: {
		views: { version: '3.0-alpha2' },
		admin: { version: '2.0-beta3', patch: { 1334804: 'http://drupal.org/files/a.patch' } },
		navbar: {
			version: '1.x-dev',
			download: { type: 'git', revision: '455f81d', branch: '7.x-1.x' },
			patch: ['https://example.test/one.patch', 'https://example.test/two.patch']
		},
		cck: { download: { type: 'git' } }
	},
	libraries: {
		backbone: {
			download: { type: 'get', url: 'https://example.test/backbone.tar.gz' }
		}
	}
};

/** Entries without their line numbers, which a parsed YAML value does not carry. */
function withoutLines(entries: Map<string, MakeEntry | null>) {
	return new Map(
		[...entries].map(([name, entry]) => [
			name,
			entry && {
				...entry,
				line: undefined,
				patches: entry.patches.map((patch) => ({ ...patch, line: undefined }))
			}
		])
	);
}

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe('parseMakeIni', () => {
	it('reads the header, defaults, includes and entries in file order', () => {
		const file = parseMakeIni(INI, 'drupal-org.make');
		expect(file.format).toBe('ini');
		expect(file.api).toBe('2');
		expect(file.core).toBe('7.x');
		expect(file.includes).toEqual(['extra.make']);
		expect(file.defaults.projects).toEqual({ subdir: 'contrib' });
		expect([...file.projects.keys()]).toEqual(['views', 'admin', 'navbar', 'cck']);
		expect(file.projects.get('views')?.version).toBe('3.0-alpha2');
		expect(file.projects.get('admin')?.version).toBe('2.0-beta3');
		expect(file.projects.get('cck')?.download).toEqual({ type: 'git' });
		expect([...file.libraries.keys()]).toEqual(['backbone']);
	});

	it('keeps keyed and listed patches in the order written', () => {
		const file = parseMakeIni(INI, 'drupal-org.make');
		expect(file.projects.get('admin')?.patches).toEqual([
			{ key: '1334804', url: 'http://drupal.org/files/a.patch', line: 8 }
		]);
		expect(file.projects.get('navbar')?.patches).toEqual([
			{ url: 'https://example.test/one.patch', line: 13 },
			{ url: 'https://example.test/two.patch', line: 14 }
		]);
	});

	it('reads a bare name in list form as a project with no options', () => {
		const file = parseMakeIni('projects[] = views\n', 'x.make');
		expect(file.projects.get('views')).toEqual({
			name: 'views',
			file: 'x.make',
			patches: [],
			unhandled: []
		});
	});

	it('reads a shorthand version assigned to the project name', () => {
		const file = parseMakeIni('projects[views] = 3.0\n', 'x.make');
		expect(file.projects.get('views')?.version).toBe('3.0');
	});

	it('keeps an option this reader does not act on, by name', () => {
		const file = parseMakeIni(
			'projects[x][custom_download][type] = foo\nprojects[x][download][md5] = abc\n',
			'x.make'
		);
		expect(file.projects.get('x')?.unhandled).toEqual(['custom_download', 'download[md5]']);
	});

	it('reads a null YAML value as a removal', () => {
		expect(parseMakeYaml({ projects: { cck: null } }, 'x.make').projects.get('cck')).toBeNull();
	});

	it('skips a malformed line with a warning that names its file and line', () => {
		const file = parseMakeIni('api = 2\nnonsense here\n', 'x.make');
		expect(file.api).toBe('2');
		expect(file.warnings).toMatchObject([
			{ file: 'x.make', line: 2, text: 'nonsense here', action: 'skipped' }
		]);
	});

	it('skips an unterminated quoted value and reads the rest of the file', () => {
		const file = parseMakeIni('core = "7.x\napi = 2\n', 'x.make');
		expect(file.core).toBeUndefined();
		expect(file.api).toBe('2');
		expect(file.warnings).toMatchObject([{ line: 1, action: 'skipped' }]);
	});

	it('skips an empty bracket that is not at the end of the key', () => {
		const file = parseMakeIni('projects[][version] = 1\nprojects[x][version] = 2\n', 'x.make');
		expect(file.projects.get('x')?.version).toBe('2');
		expect(file.warnings).toMatchObject([{ line: 1, action: 'skipped' }]);
	});

	it('refuses a file whose only line cannot be read, so it never reads as empty', () => {
		expect(codeOf(() => parseMakeIni('projects[][version] = 1\n', 'x.make'))).toBe(
			'Unsatisfiable'
		);
	});

	it('accepts a repeated option whose repeats are byte-identical', () => {
		const file = parseMakeIni(
			'api = 2\napi = 2\nprojects[x][version] = 1.0\nprojects[x][version] = 1.0\n',
			'x.make'
		);
		expect(file.api).toBe('2');
		expect(file.projects.get('x')?.version).toBe('1.0');
	});

	it('keeps the last of two different values for one option and warns naming both lines', () => {
		const file = parseMakeIni(
			'projects[x][version] = 1.0\nprojects[x][version] = 1.1\n',
			'x.make'
		);
		expect(file.projects.get('x')?.version).toBe('1.1');
		expect(file.warnings).toMatchObject([
			{
				file: 'x.make',
				line: 1,
				action: 'repaired',
				repaired: 'projects[x][version] = 1.1',
				reason: expect.stringContaining('lines 1 and 2')
			}
		]);
	});

	it('skips a nested md5 patch with its line and keeps the project and its other patches', () => {
		const text =
			'projects[x][version] = 1.0\nprojects[x][patch][1][url] = https://example.test/a.patch\nprojects[x][patch][2] = https://example.test/b.patch\n';
		const file = parseMakeIni(text, 'x.make');
		expect(file.projects.get('x')?.version).toBe('1.0');
		expect(file.projects.get('x')?.patches).toEqual([
			{ key: '2', url: 'https://example.test/b.patch', line: 3 }
		]);
		expect(file.warnings).toEqual([
			{
				file: 'x.make',
				line: 2,
				text: 'projects[x][patch][1][url] = https://example.test/a.patch',
				action: 'skipped',
				reason: expect.stringContaining('nested form')
			}
		]);
	});

	it('keeps an api other than 2 with a warning, and reads the file with the api 2 rules', () => {
		const file = parseMakeIni('api = 3\nprojects[x][version] = 1.0\n', 'x.make');
		expect(file.api).toBe('3');
		expect(file.projects.get('x')?.version).toBe('1.0');
		expect(file.warnings).toEqual([
			{
				file: 'x.make',
				line: 1,
				text: 'api = 3',
				action: 'kept',
				reason: 'api 3 is read with the api 2 rules'
			}
		]);
	});
});

describe('parseMakeYaml', () => {
	it('reads the same content as the INI form to the same typed file', () => {
		const fromIni = parseMakeIni(INI, 'drupal-org.make');
		const fromYaml = parseMakeYaml(YAML, 'drupal-org.make');
		expect(fromYaml.format).toBe('yaml');
		expect(fromYaml.projects).toEqual(withoutLines(fromIni.projects));
		expect(fromYaml.libraries).toEqual(withoutLines(fromIni.libraries));
		expect(fromYaml.defaults).toEqual(fromIni.defaults);
		expect(fromYaml.includes).toEqual(fromIni.includes);
		expect(fromYaml.core).toBe(fromIni.core);
	});

	it('refuses a document that is not a mapping', () => {
		expect(codeOf(() => parseMakeYaml(['views'], 'x.yml'))).toBe('UnsupportedFeature');
	});
});

describe('parseMakeIni: repairs and skips', () => {
	it('reads a clean file with no warnings', () => {
		expect(parseMakeIni(INI, 'drupal-org.make').warnings).toEqual([]);
	});

	it('reads Windows line endings with no warning', () => {
		const file = parseMakeIni('api = 2\r\nprojects[x][version] = 1.0\r\n', 'x.make');
		expect(file.projects.get('x')?.version).toBe('1.0');
		expect(file.warnings).toEqual([]);
	});

	it('repairs a key whose opening bracket is missing, and records the repair', () => {
		const file = parseMakeIni('projects[svc]download][branch] = 7.x-2.x\n', 'x.make');
		expect(file.projects.get('svc')?.download?.branch).toBe('7.x-2.x');
		expect(file.warnings).toEqual([
			{
				file: 'x.make',
				line: 1,
				text: 'projects[svc]download][branch] = 7.x-2.x',
				action: 'repaired',
				repaired: 'projects[svc][download][branch] = 7.x-2.x',
				reason: expect.any(String)
			}
		]);
	});

	it('repairs a key whose closing bracket is missing', () => {
		const file = parseMakeIni('projects[views][version = 3.0\n', 'x.make');
		expect(file.projects.get('views')?.version).toBe('3.0');
		expect(file.warnings).toMatchObject([
			{ line: 1, action: 'repaired', repaired: 'projects[views][version] = 3.0' }
		]);
	});

	it('strips a stray comment marker attached to a value', () => {
		const file = parseMakeIni(
			'projects[views][version] = 3.0;\nprojects[admin][version] = 2.0#\n',
			'x.make'
		);
		expect(file.projects.get('views')?.version).toBe('3.0');
		expect(file.projects.get('admin')?.version).toBe('2.0');
		expect(file.warnings.map((warning) => warning.line)).toEqual([1, 2]);
	});

	it('removes whitespace inside a key, and reads spacing around the equals sign without a warning', () => {
		const spaced = parseMakeIni('projects[views]\t[version] = 3.0\n', 'x.make');
		expect(spaced.projects.get('views')?.version).toBe('3.0');
		expect(spaced.warnings).toMatchObject([
			{ line: 1, action: 'repaired', repaired: 'projects[views][version] = 3.0' }
		]);
		const bare = parseMakeIni(
			'projects[views][version]\t=\t3.0\nprojects[x][version]=1.0\n',
			'x.make'
		);
		expect(bare.projects.get('views')?.version).toBe('3.0');
		expect(bare.projects.get('x')?.version).toBe('1.0');
		expect(bare.warnings).toEqual([]);
	});

	it('keeps the last of two different values for one scalar and names both lines', () => {
		const file = parseMakeIni(
			'projects[x][version] = 1.0\nprojects[x][version] = 1.1\n',
			'x.make'
		);
		expect(file.projects.get('x')?.version).toBe('1.1');
		expect(file.warnings).toMatchObject([
			{
				file: 'x.make',
				line: 1,
				action: 'repaired',
				reason: expect.stringContaining('lines 1 and 2')
			}
		]);
	});

	it('skips a line it cannot repair, keeps the rest, and records the skip', () => {
		const file = parseMakeIni('api = 2\nnonsense here\nprojects[x][version] = 1.0\n', 'x.make');
		expect(file.api).toBe('2');
		expect(file.projects.get('x')?.version).toBe('1.0');
		expect(file.warnings).toMatchObject([
			{
				file: 'x.make',
				line: 2,
				text: 'nonsense here',
				action: 'skipped',
				reason: expect.any(String)
			}
		]);
	});

	it('skips a key nested under a value and keeps the value', () => {
		const file = parseMakeIni('projects[x] = 1.0\nprojects[x][version] = 2.0\n', 'x.make');
		expect(file.projects.get('x')?.version).toBe('1.0');
		expect(file.warnings).toMatchObject([{ line: 2, action: 'skipped' }]);
	});

	it('refuses a file in which every line is skipped, so it never reads as empty', () => {
		expect(codeOf(() => parseMakeIni('nonsense here\nmore nonsense\n', 'x.make'))).toBe(
			'Unsatisfiable'
		);
	});
});
