import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateAutoload, type SourceTree } from '../../src/composer/autoload';
import { generatePlatformCheck, type PlatformCheckInput } from '../../src/composer/platform-check';
import { isBuildsmithError } from '../../src/core/errors';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

const cases: Record<string, PlatformCheckInput> = {
	'php-lower-bound-ext': {
		checkPlatform: true,
		packages: [
			{
				name: 'acme/app',
				require: {
					php: '>=8.1',
					'ext-json': '*',
					'ext-pcntl': '*',
					'ext-zend-opcache': '*',
					'ext-Mixed': '*'
				}
			},
			{ name: 'acme/lib', require: { php: '^8.2', 'php-64bit': '*', 'ext-json': '*' } }
		]
	},
	'php-only': {
		checkPlatform: 'php-only',
		packages: [{ name: 'acme/app', require: { php: '^8.3', 'ext-json': '*' } }]
	},
	'no-check-needed': {
		checkPlatform: true,
		packages: [{ name: 'acme/app', require: { php: '*', 'monolog/monolog': '^3.0' } }]
	},
	'exclusive-lower': {
		checkPlatform: true,
		packages: [{ name: 'acme/app', require: { php: '>8.0.5' } }]
	},
	'only-64bit': {
		checkPlatform: true,
		packages: [{ name: 'acme/app', require: { 'php-64bit': '*' } }]
	},
	'dev-skipped': {
		checkPlatform: true,
		devPackageNames: ['acme/dev'],
		packages: [
			{ name: 'acme/app', require: { php: '^8.1' } },
			{ name: 'acme/dev', require: { php: '^9.0', 'ext-xdebug': '*' } }
		]
	},
	'provided-star': {
		checkPlatform: true,
		packages: [
			{ name: 'acme/app', require: { 'ext-json': '*' } },
			{ name: 'acme/shim', provide: { 'ext-json': '*' } }
		]
	},
	'php-caret-zero': {
		checkPlatform: true,
		packages: [{ name: 'acme/app', require: { php: '^0.7 || ^8.0' } }]
	},
	'php-readline-cli': {
		checkPlatform: true,
		packages: [
			{ name: 'acme/app', require: { php: '~8.1.2', 'ext-readline': '*', 'ext-ctype': '*' } }
		]
	}
};

// The oracle install skipped platform checks, so these texts come from Composer's own
// getPlatformCheck run on the same packages.
const composerOutputs = JSON.parse(
	readFileSync(join(fixtures, 'platform-check-composer.json'), 'utf8')
) as { id: string; out: string | null }[];

function thrownCode(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : undefined;
	}
	return undefined;
}

function checkWith(require: Record<string, string>) {
	return { checkPlatform: true as const, packages: [{ name: 'acme/app', require }] };
}

describe('platform_check.php against Composer 2.9.8 output', () => {
	it.each(composerOutputs.map(({ id, out }) => [id, out] as const))('%s', (id, out) => {
		expect(generatePlatformCheck(cases[id] as PlatformCheckInput)).toBe(out);
	});
});

describe('extension names are refused when they could break the PHP string literal', () => {
	it.each(["ext-x'; system('id');//", 'ext-a;b', 'ext-a\\b'])('refuses %s', (target) => {
		expect(thrownCode(() => generatePlatformCheck(checkWith({ [target]: '*' })))).toBe(
			'UnsupportedFeature'
		);
	});

	it.each([
		['ext-zend-opcache', 'zend opcache'],
		['ext-pdo_mysql', 'pdo_mysql'],
		['ext-ctype', 'ctype']
	])('still writes the check for %s', (target, label) => {
		const out = generatePlatformCheck(checkWith({ php: '^8.1', [target]: '*' }));
		expect(out).toContain(`extension_loaded('${label}')`);
	});
});

describe('the PHP bound and its message carry only digits', () => {
	it.each(['>=8.1', '^8.1', '~8.1.2', '>8.0.5', '>=8.1.0-beta2', '>=2024.01.01'])(
		'writes numbers for %s',
		(php) => {
			const out = generatePlatformCheck(checkWith({ php })) ?? '';
			expect(out).toMatch(/PHP_VERSION_ID (>=|>) \d+\)\)/);
			expect(out).toMatch(/require a PHP version "(>=|>) \d+\.\d+\.\d+"/);
		}
	);

	it.each(['dev-main as 8.1', '>=dev-main'])(
		'writes no version text for a branch lower bound in %s',
		(php) => {
			expect(generatePlatformCheck(checkWith({ php })) ?? '').not.toContain('PHP_VERSION_ID');
		}
	);

	it('refuses a PHP constraint it cannot read', () => {
		expect(thrownCode(() => generatePlatformCheck(checkWith({ php: 'latest' })))).toBe(
			'UnsupportedFeature'
		);
	});
});

describe('provider constraints', () => {
	it('refuses an extension provider whose constraint is not *', () => {
		const input = {
			checkPlatform: true as const,
			packages: [
				{ name: 'acme/app', require: { 'ext-json': '*' } },
				{ name: 'acme/shim', provide: { 'ext-json': '^1.0' } }
			]
		};
		expect(thrownCode(() => generatePlatformCheck(input))).toBe('UnsupportedFeature');
	});
});

describe('generateAutoload wiring', () => {
	const tree: SourceTree = { kind: () => null, read: () => null, list: () => [] };
	const base = {
		root: { name: 'acme/app', requires: [], platform: { require: { php: '>=8.1' } } },
		packages: [],
		devMode: true,
		optimize: true,
		suffix: 'testsuffix',
		tree,
		scanClasses: () => []
	};

	it('writes platform_check.php and requires it from autoload_real.php only when on', () => {
		const on = generateAutoload({ ...base, platformCheck: true });
		const off = generateAutoload({ ...base, platformCheck: false });
		const requireLine = "        require __DIR__ . '/platform_check.php';\n\n";

		expect(on.get('composer/platform_check.php')).toContain('PHP_VERSION_ID >= 80100');
		expect(off.has('composer/platform_check.php')).toBe(false);

		const realOn = on.get('composer/autoload_real.php') ?? '';
		expect(realOn).toContain(requireLine);
		expect(realOn.replace(requireLine, '')).toBe(off.get('composer/autoload_real.php'));
	});
});
