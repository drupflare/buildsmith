import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
	generateInstallerTypes,
	readInstallers,
	type InstallerData
} from '../../scripts/gen-installers';
import {
	INSTALLER_FRAMEWORKS,
	INSTALLER_TYPES,
	UNSUPPORTED_INSTALLERS
} from '../../src/composer/installer-types';

const CORPUS =
	'/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site/vendor/composer/installers/src/Composer/Installers';
const COMMITTED = join(
	dirname(fileURLToPath(import.meta.url)),
	'../../src/composer/installer-types.ts'
);

const LOCATIONS = String.raw`    protected $locations = array('module' => 'mods/{$name}/');`;

const created: string[] = [];

afterAll(() => {
	for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function corpus(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), 'installers-'));
	created.push(dir);
	for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
	return dir;
}

function installerFile(claims: Record<string, string>): string {
	const lines = Object.entries(claims).map(([key, value]) => `        '${key}' => '${value}'`);
	return `<?php\nclass Installer extends LibraryInstaller\n{\n    private $supportedTypes = array(\n${lines.join(',\n')}\n    );\n}\n`;
}

function installerClass(name: string, body: string, parent = 'BaseInstaller'): string {
	return `<?php\nclass ${name} extends ${parent}\n{\n${body}\n}\n`;
}

/** Reads one installer class claimed as framework `box`, which a synthetic fixture defines. */
function readBox(body: string, parent?: string): InstallerData {
	return readInstallers(
		corpus({
			'Installer.php': installerFile({ box: 'BoxInstaller' }),
			'BoxInstaller.php': installerClass('BoxInstaller', body, parent)
		})
	);
}

function reasonOf(body: string, parent?: string): string {
	const item = readBox(body, parent).unsupported.find((entry) => entry.framework === 'box');
	if (item === undefined) throw new Error('the box installer was not refused');
	return item.reason;
}

describe('installer class reading', () => {
	it('turns a flat inflectPackageVars into rules over name and vendor, in order', () => {
		const data = readBox(String.raw`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        $vars['name'] = strtolower($this->pregReplace('/(?<=\\w)([A-Z])/', '_\\1', $vars['name']));
        $vars['vendor'] = str_replace(array('-', '_'), ' ', $vars['vendor']);
        return $vars;
    }`);
		expect(data.entries.get('box-module')).toEqual({
			framework: 'box',
			template: 'mods/{$name}/',
			rules: [
				{ var: 'name', op: 'regex', pattern: '(?<=\\w)([A-Z])', flags: '', replace: '_$1' },
				{ var: 'name', op: 'lower' },
				{ var: 'vendor', op: 'replace', search: '-', replace: ' ' },
				{ var: 'vendor', op: 'replace', search: '_', replace: ' ' }
			]
		});
	});

	it('maps each closed-set call, innermost first, and keeps the PHP pattern flags', () => {
		const data = readBox(String.raw`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        $vars['name'] = str_replace(' ', '', ucwords(ucfirst(strtolower($vars['name']))));
        $vars['vendor'] = $this->pregReplace('/[^a-z]/i', '', $vars['vendor']);
        $vars['vendor'] = $this->pregReplace('/(a)/', '[\\1]', $vars['vendor']);
        return $vars;
    }`);
		expect(data.entries.get('box-module')?.rules).toEqual([
			{ var: 'name', op: 'lower' },
			{ var: 'name', op: 'ucfirst' },
			{ var: 'name', op: 'ucwords' },
			{ var: 'name', op: 'replace', search: ' ', replace: '' },
			{ var: 'vendor', op: 'regex', pattern: '[^a-z]', flags: 'i', replace: '' },
			{ var: 'vendor', op: 'regex', pattern: '(a)', flags: '', replace: '[$1]' }
		]);
	});

	it('applies only the branch whose type matches, and nothing to a type no branch covers', () => {
		const data = readBox(String.raw`    protected $locations = array(
        'module' => 'mods/{$name}/',
        'plugin' => 'plugins/{$name}/',
        'theme' => 'themes/{$name}/',
    );
    public function inflectPackageVars(array $vars): array
    {
        if ($vars['type'] === 'box-module' || $vars['type'] == 'box-plugin') {
            return $this->inflectPluginVars($vars);
        }
        return $vars;
    }
    protected function inflectPluginVars(array $vars): array
    {
        $vars['name'] = str_replace('-', ' ', $vars['name']);
        return $vars;
    }`);
		const rule = [{ var: 'name', op: 'replace', search: '-', replace: ' ' }];
		expect(data.entries.get('box-module')?.rules).toEqual(rule);
		expect(data.entries.get('box-plugin')?.rules).toEqual(rule);
		expect(data.entries.get('box-theme')?.rules).toEqual([]);
	});

	it('refuses an installer that overrides a method the rule set does not cover', () => {
		expect(
			reasonOf(`${LOCATIONS}
    public function getInstallPath(PackageInterface $package): string
    {
        return 'x';
    }`)
		).toContain('getInstallPath');
	});

	it('refuses a value the rule set cannot express, and names the call', () => {
		expect(
			reasonOf(`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        $vars['name'] = preg_replace_callback('/a/', 'strtoupper', $vars['name']);
        return $vars;
    }`)
		).toContain('preg_replace_callback');
	});

	it('refuses a double-quoted string with interpolation', () => {
		expect(
			reasonOf(`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        $vars['name'] = str_replace('a', "$x", $vars['name']);
        return $vars;
    }`)
		).toContain('$x');
	});

	it('refuses a getLocations that depends on the framework type', () => {
		expect(
			reasonOf(`    public function getLocations(string $frameworkType): array
    {
        if ($frameworkType === 'box') {
            $this->locations['plugin'] = 'plugins/{$name}/';
        }
        return $this->locations;
    }
${LOCATIONS}`)
		).toContain('getLocations');
	});

	it('refuses a parent other than BaseInstaller', () => {
		expect(reasonOf(LOCATIONS, 'LibraryInstaller')).toContain('extends LibraryInstaller');
	});

	it('refuses a regex replacement with a dollar sign, a non-i flag, and a dispatch to a missing method', () => {
		expect(
			reasonOf(`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        $vars['name'] = $this->pregReplace('/a/', '$1', $vars['name']);
        return $vars;
    }`)
		).toContain('replacement');
		expect(
			reasonOf(`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        $vars['name'] = $this->pregReplace('/a/m', '', $vars['name']);
        return $vars;
    }`)
		).toContain('flags');
		expect(
			reasonOf(`${LOCATIONS}
    public function inflectPackageVars(array $vars): array
    {
        if ($vars['type'] === 'box-module') {
            return $this->inflectMissingVars($vars);
        }
        return $vars;
    }`)
		).toContain('inflectMissingVars');
	});

	it('refuses an inflection method that takes more than $vars', () => {
		expect(
			reasonOf(`${LOCATIONS}
    public function inflectPackageVars(array $vars, array $extra): array
    {
        return $vars;
    }`)
		).toContain('takes more than $vars');
	});

	it('refuses two installers that claim the same full type', () => {
		const dir = corpus({
			'Installer.php': installerFile({ a: 'AInstaller', 'a-b': 'ABInstaller' }),
			'AInstaller.php': installerClass(
				'AInstaller',
				String.raw`    protected $locations = array('b-c' => 'x/');`
			),
			'ABInstaller.php': installerClass(
				'ABInstaller',
				String.raw`    protected $locations = array('c' => 'y/');`
			)
		});
		expect(() => readInstallers(dir)).toThrow('two installers claim type a-b-c');
	});

	it('fails when Installer.php has no supportedTypes map, or lists a framework twice', () => {
		expect(() =>
			readInstallers(corpus({ 'Installer.php': '<?php class Installer {}' }))
		).toThrow('no $supportedTypes');
		const dir = corpus({
			'Installer.php': `<?php\n    private $supportedTypes = array(\n        'box' => 'BoxInstaller',\n        'box' => 'BoxInstaller'\n    );\n`
		});
		expect(() => readInstallers(dir)).toThrow('lists box twice');
	});

	it('generates the same module from the same input', () => {
		const dir = corpus({
			'Installer.php': installerFile({ box: 'BoxInstaller' }),
			'BoxInstaller.php': installerClass('BoxInstaller', LOCATIONS)
		});
		expect(generateInstallerTypes(dir)).toBe(generateInstallerTypes(dir));
	});
});

describe.skipIf(!existsSync(CORPUS))(
	'regeneration from the oracle PHP (skipped when the composer/installers corpus is missing)',
	() => {
		it('matches the committed src/composer/installer-types.ts byte for byte', () => {
			expect(generateInstallerTypes(CORPUS)).toBe(readFileSync(COMMITTED, 'utf8'));
		});
	}
);

describe('committed installer table', () => {
	it('names every installer the rule set does not cover, with a reason', () => {
		const names = UNSUPPORTED_INSTALLERS.map((item) => item.installer);
		for (const installer of [
			'AglInstaller',
			'BitrixInstaller',
			'CakePHPInstaller',
			'ExpressionEngineInstaller',
			'GravInstaller',
			'MauticInstaller',
			'OxidInstaller',
			'ShopwareInstaller',
			'SilverStripeInstaller',
			'TaoInstaller'
		]) {
			expect(names, installer).toContain(installer);
		}
		for (const item of UNSUPPORTED_INSTALLERS) expect(item.reason, item.installer).not.toBe('');
	});

	it('emits no type for an unsupported framework', () => {
		for (const item of UNSUPPORTED_INSTALLERS) {
			const claimed = Object.values(INSTALLER_TYPES).some(
				(entry) => entry.framework === item.framework
			);
			expect(claimed, item.framework).toBe(false);
		}
	});

	it('names each type after the framework it belongs to', () => {
		for (const [type, entry] of Object.entries(INSTALLER_TYPES)) {
			expect(INSTALLER_FRAMEWORKS[entry.framework], type).toBeDefined();
			expect(type.startsWith(`${entry.framework}-`), type).toBe(true);
		}
	});
});
