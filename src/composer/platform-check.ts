/**
 * Generates `vendor/composer/platform_check.php` the way Composer 2.9.8's
 * `AutoloadGenerator::getPlatformCheck` does: a PHP lower bound, the 64-bit requirement, and the
 * extensions the packages require.
 * @module
 */
import { BuildsmithError } from '../core/errors';
import { parseConstraint } from './constraint';
import { boundAbove, type Bound } from './version';

/** The link maps of one package that the platform check reads. */
export interface PlatformLinks {
	require?: Readonly<Record<string, string>>;
	replace?: Readonly<Record<string, string>>;
	provide?: Readonly<Record<string, string>>;
}

/** One package in the check's package map. The root package is included. */
export interface PlatformPackage extends PlatformLinks {
	name: string;
}

/** What the platform check reads from a set of packages. */
export interface PlatformCheckInput {
	packages: readonly PlatformPackage[];
	/** Packages whose requirements are skipped, because they are dev-only. */
	devPackageNames?: readonly string[];
	/** `true` checks PHP, the 64-bit build, and extensions. `'php-only'` checks PHP alone. */
	checkPlatform: true | 'php-only';
}

const ZERO: Bound = { version: '0.0.0.0-dev', inclusive: true };
const POSITIVE_INFINITY_VERSION = '9223372036854775807.0.0.0';

// Composer's pcntl and readline checks run only under the CLI.
const CLI_ONLY_EXTENSIONS = new Set(['pcntl', 'readline']);

function isZero(bound: Bound): boolean {
	return bound.version === ZERO.version && bound.inclusive;
}

function isPositiveInfinity(bound: Bound): boolean {
	return bound.version === POSITIVE_INFINITY_VERSION && !bound.inclusive;
}

/** `intval` on one version segment: the leading digits, or 0. */
function segment(text: string | undefined): number {
	return Number.parseInt(text ?? '', 10) || 0;
}

/** Composer's `$formatToPhpVersionId`: `8.1.0.0-dev` becomes 80100. */
function phpVersionId(bound: Bound): number {
	if (isZero(bound)) return 0;
	if (isPositiveInfinity(bound)) return 99999;
	const chunks = bound.version.replaceAll('-', '.').split('.');
	return segment(chunks[0]) * 10000 + segment(chunks[1]) * 100 + segment(chunks[2]);
}

/** Composer's `$formatToHumanReadable`: the first three segments, as shown in the error text. */
function humanVersion(bound: Bound): string {
	if (isPositiveInfinity(bound)) return '99999';
	return bound.version.replaceAll('-', '.').split('.').slice(0, 3).join('.');
}

/**
 * Whether a package provides or replaces an extension with a constraint that covers the requirement.
 * Only `*` is decided here. Any other provider constraint needs Composer's constraint-to-constraint
 * matcher, which this module does not port, so the caller gets an error instead of a guess.
 */
function providerCovers(provided: string, required: string, extension: string): boolean {
	if (provided.trim() === '*') return true;
	throw new BuildsmithError(
		'UnsupportedFeature',
		`platform check cannot compare the provider ${provided} of ext-${extension} with ${required}`,
		{
			stage: 'layout',
			remedy: 'Set platform-check to false, or write the platform_check.php another way.'
		}
	);
}

/**
 * The `platform_check.php` text for a package set, or null when nothing needs checking. Composer
 * writes the file only when this returns text, and `autoload_real.php` requires it only then.
 *
 * @param input - The packages, the dev-only names, and the check level.
 * @returns The PHP file text, or null.
 * @throws {BuildsmithError} `UnsupportedFeature` for a PHP constraint this grammar cannot read, or an
 * extension provider whose constraint is not `*`.
 */
export function generatePlatformCheck(input: PlatformCheckInput): string | null {
	const devNames = new Set(input.devPackageNames ?? []);
	const providers = new Map<string, string[]>();
	for (const pkg of input.packages) {
		for (const links of [pkg.replace ?? {}, pkg.provide ?? {}]) {
			for (const [target, constraint] of Object.entries(links)) {
				const ext = /^ext-(.+)$/.exec(target.toLowerCase());
				if (!ext) continue;
				const list = providers.get(ext[1] as string) ?? [];
				list.push(constraint);
				providers.set(ext[1] as string, list);
			}
		}
	}

	let lowest: Bound = ZERO;
	let needs64Bit = false;
	const extensions = new Map<string, string>();
	for (const pkg of input.packages) {
		if (devNames.has(pkg.name)) continue;
		for (const [rawTarget, constraint] of Object.entries(pkg.require ?? {})) {
			// Composer's loader lowercases link targets, so `ext-Mixed` is checked as `ext-mixed`
			const target = rawTarget.toLowerCase();
			if (target === 'php' || target === 'php-64bit') {
				const bound = parseConstraint(constraint).lowerBound();
				if (boundAbove(bound, lowest, '>')) lowest = bound;
			}
			if (target === 'php-64bit') needs64Bit = true;

			const ext = /^ext-(.+)$/.exec(target);
			if (input.checkPlatform !== true || !ext) continue;
			const name = ext[1] as string;
			// the name lands inside a PHP string literal and comes from package manifests
			if (!/^[a-z0-9_.-]+$/.test(name)) {
				throw new BuildsmithError(
					'UnsupportedFeature',
					`extension name "${name}" in a platform requirement has characters Composer never uses`,
					{
						stage: 'layout',
						remedy: 'remove the requirement or fix the package manifest'
					}
				);
			}
			const covering = (providers.get(name) ?? []).some((provided) =>
				providerCovers(provided, constraint, name)
			);
			if (covering) continue;

			const label = name === 'zend-opcache' ? 'zend opcache' : name;
			const quoted = `'${label}'`;
			extensions.set(
				quoted,
				CLI_ONLY_EXTENSIONS.has(label)
					? `PHP_SAPI !== 'cli' || extension_loaded(${quoted}) || $missingExtensions[] = ${quoted};\n`
					: `extension_loaded(${quoted}) || $missingExtensions[] = ${quoted};\n`
			);
		}
	}

	let phpCheck = '';
	if (!isZero(lowest)) {
		const operator = lowest.inclusive ? '>=' : '>';
		const condition = `PHP_VERSION_ID ${operator} ${phpVersionId(lowest)}`;
		const error = `"${operator} ${humanVersion(lowest)}"`;
		phpCheck = `\nif (!(${condition})) {\n    $issues[] = 'Your Composer dependencies require a PHP version ${error}. You are running ' . PHP_VERSION . '.';\n}\n`;
	}
	if (needs64Bit) {
		phpCheck += `\nif (PHP_INT_SIZE !== 8) {\n    $issues[] = 'Your Composer dependencies require a 64-bit build of PHP.';\n}\n`;
	}

	let extensionCheck = '';
	if (extensions.size > 0) {
		const entries = [...extensions.keys()]
			.sort()
			.map((key) => extensions.get(key))
			.join('');
		extensionCheck = `\n$missingExtensions = array();\n${entries}\nif ($missingExtensions) {\n    $issues[] = 'Your Composer dependencies require the following PHP extensions to be installed: ' . implode(', ', $missingExtensions) . '.';\n}\n`;
	}

	if (phpCheck === '' && extensionCheck === '') return null;

	return `<?php

// platform_check.php @generated by Composer

$issues = array();
${phpCheck}${extensionCheck}
if ($issues) {
    if (!headers_sent()) {
        header('HTTP/1.1 500 Internal Server Error');
    }
    if (!ini_get('display_errors')) {
        if (PHP_SAPI === 'cli' || PHP_SAPI === 'phpdbg') {
            fwrite(STDERR, 'Composer detected issues in your platform:' . PHP_EOL.PHP_EOL . implode(PHP_EOL, $issues) . PHP_EOL.PHP_EOL);
        } elseif (!headers_sent()) {
            echo 'Composer detected issues in your platform:' . PHP_EOL.PHP_EOL . str_replace('You are running '.PHP_VERSION.'.', '', implode(PHP_EOL, $issues)) . PHP_EOL.PHP_EOL;
        }
    }
    throw new \\RuntimeException(
        'Composer detected issues in your platform: ' . implode(' ', $issues)
    );
}
`;
}
