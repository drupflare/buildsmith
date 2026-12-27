import { TarLimitError, untarStream } from '@drupflare/untarl';
import { defaultLimits, gunzip, readZipTree } from '../../archive';
import { drain, guardedFetch } from '../../composer/http';
import { BudgetMeter, defaultBudget } from '../../core/budget';
import { BuildsmithError, isBuildsmithError } from '../../core/errors';
import type { Budget, Host, Provenance, TreeEntry } from '../../core/types';
import { publicHttpsRemote } from '../../git/transport/http';
import { putBytes } from '../../storage/cas';
import { assertSafePath } from '../../storage/manifest';
import {
	assertSlug,
	resolvePackages,
	verifyDigest,
	versionAtLeast,
	type WordPressCore,
	type WordPressFetchContext,
	type WordPressFile,
	type WordPressPackage,
	type WordPressSource
} from './packages';

export interface PrepareWordPressOptions {
	/** The site address, `scheme://host[:port]`. Written to `WP_HOME` and `WP_SITEURL`. */
	origin: string;
	/** The core release. `WORDPRESS_CORE` is the worker's pin. */
	core: WordPressCore;
	/**
	 * The driver map `bakeDriver` packs for WordPress, keyed by tree path. It holds the bridge at
	 * `wp-content/db.php`, which sends queries to the consumer's MySQL translator.
	 */
	driver: Readonly<Record<string, string>>;
	/** Plugins and themes the site runs. Their `Requires Plugins` are resolved from `catalog`. */
	packages?: readonly WordPressSource[];
	/** Sources for plugins named by `Requires Plugins` and not in `packages`, keyed by slug. */
	catalog?: Readonly<Record<string, WordPressSource>>;
	/** The PHP version the site runs on, checked against each `Requires PHP` header. */
	php: string;
	tablePrefix?: string;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	budget?: Budget;
	allowRemote?: WordPressFetchContext['allowRemote'];
	signal?: AbortSignal;
}

/** A requirement a package states that the target does not meet. The package still installs. */
export interface WordPressWarning {
	package: string;
	reason: string;
}

export interface PreparedWordPress {
	/** Tree entries for core, every package, the driver and `wp-config.php`. Store them as a tree. */
	entries: TreeEntry[];
	core: string;
	packages: {
		type: WordPressPackage['type'];
		slug: string;
		version: string;
		provenance: Provenance;
		pin?: string;
	}[];
	/** Plugin main files as WordPress names them, dependencies first. */
	activate: string[];
	warnings: WordPressWarning[];
}

const SALT_NAMES = [
	'AUTH_KEY',
	'SECURE_AUTH_KEY',
	'LOGGED_IN_KEY',
	'NONCE_KEY',
	'AUTH_SALT',
	'SECURE_AUTH_SALT',
	'LOGGED_IN_SALT',
	'NONCE_SALT'
] as const;
/**
 * Lays out a WordPress site in a tree: core at the root, plugins and themes under `wp-content`,
 * the driver's files (the bridge at `wp-content/db.php`, must-use plugins and shims), and a
 * `wp-config.php` with eight 64-character salts from the platform CSPRNG. Nothing is installed
 * here; `installWordPress` runs core's installer.
 *
 * Throws `IntegrityMismatch` for a pinned archive whose digest differs or a core tarball whose
 * version is not the one asked for, `Unsatisfiable` for a dependency no source supplies or a driver
 * map without `wp-content/db.php`, and `PolicyDenied` for an origin or prefix that cannot be written
 * into the config. A version the target misses is a warning in the result.
 */
export async function prepareWordPress(
	options: PrepareWordPressOptions
): Promise<PreparedWordPress> {
	if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(options.origin)) {
		throw new BuildsmithError('PolicyDenied', `${options.origin} is not a site origin`, {
			stage: 'plan',
			remedy: 'write the origin as scheme://host[:port]'
		});
	}
	const prefix = options.tablePrefix ?? 'wp_';
	if (!/^[A-Za-z0-9_]+$/.test(prefix)) {
		throw new BuildsmithError(
			'PolicyDenied',
			'the table prefix has characters outside A-Z a-z 0-9 _',
			{ stage: 'plan' }
		);
	}
	const meter = new BudgetMeter(options.budget ?? defaultBudget('economy'));
	const ctx: WordPressFetchContext = {
		host: options.host,
		meter,
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		...(options.signal ? { signal: options.signal } : {})
	};

	if (options.driver['wp-content/db.php'] === undefined) {
		throw new BuildsmithError('Unsatisfiable', 'the driver map has no wp-content/db.php', {
			stage: 'plan',
			remedy: 'pack the WordPress driver with bakeDriver(sources, { cms: "wordpress" })'
		});
	}
	const coreFiles = await loadCore(options.core, ctx);

	const packages = await resolvePackages(options.packages ?? [], options.catalog ?? {}, ctx);
	const warnings = requirementWarnings(packages, options.core.version, options.php);

	const files = new Map<string, WordPressFile>();
	for (const file of coreFiles) files.set(file.path, file);
	for (const pkg of packages) {
		for (const file of pkg.files) files.set(`${dirOf(pkg)}/${file.path}`, file);
	}
	for (const [path, text] of Object.entries(options.driver)) {
		files.set(path, { path, bytes: new TextEncoder().encode(text), mode: '100644' });
	}
	const values: Record<string, string> = {
		DB_NAME: 'wordpress',
		DB_USER: 'bridge',
		DB_PASSWORD: '',
		DB_HOST: 'bridge',
		...salts()
	};
	files.set('wp-config.php', {
		path: 'wp-config.php',
		bytes: new TextEncoder().encode(
			configText(`'${options.origin}'`, prefix, (name) => `'${values[name]}'`)
		),
		mode: '100644'
	});

	const entries: TreeEntry[] = [];
	for (const [path, file] of files) {
		assertSafePath(path);
		meter.spend('files');
		meter.spend('expanded', file.bytes.byteLength);
		const digest = await putBytes(options.host.blobs, file.bytes);
		entries.push({ path, mode: file.mode, size: file.bytes.byteLength, digest });
	}

	return {
		entries,
		core: options.core.version,
		packages: packages.map((p) => ({
			type: p.type,
			slug: p.slug,
			version: p.version,
			provenance: p.provenance,
			...(p.pin !== undefined ? { pin: p.pin } : {})
		})),
		activate: packages.filter((p) => p.type === 'plugin').map((p) => `${p.slug}/${p.main}`),
		warnings
	};
}

function dirOf(pkg: WordPressPackage): string {
	assertSlug(pkg.slug);
	return pkg.type === 'plugin'
		? `wp-content/plugins/${pkg.slug}`
		: `wp-content/themes/${pkg.slug}`;
}

/** Fetches the core tarball, checks its digest, and reads it with its top folder stripped. */
async function loadCore(core: WordPressCore, ctx: WordPressFetchContext): Promise<WordPressFile[]> {
	const doc = await guardedFetch(ctx.host, core.tarball, {
		meter: ctx.meter,
		allowRemote: ctx.allowRemote,
		...(ctx.signal ? { signal: ctx.signal } : {}),
		maxBytes: ctx.meter.budget.maxTransferBytes
	});
	if (doc === null) {
		throw new BuildsmithError('Unsatisfiable', `${core.tarball} is not published`, {
			stage: 'resolve',
			remedy: 'pin a release WordPress publishes'
		});
	}
	verifyDigest(doc.bytes, core.digest, core.tarball);
	const limits = defaultLimits(ctx.meter.budget);
	const files: WordPressFile[] = [];
	try {
		// wordpress.org ships a zip; a GitHub source archive is gzipped
		if (doc.bytes[0] === 0x50 && doc.bytes[1] === 0x4b) {
			for await (const file of readZipTree(doc.bytes, limits, { strip: 'auto' })) {
				files.push({
					path: file.path,
					bytes: file.bytes,
					mode: (file.mode & 0o111) !== 0 ? '100755' : '100644'
				});
			}
		} else {
			const stream = gunzip(streamOf(doc.bytes), { maxBytes: limits.expandedBytes });
			for await (const entry of untarStream(stream, {
				strip: 1,
				links: 'refuse',
				maxEntries: limits.entries,
				maxEntryBytes: limits.entryBytes,
				maxTotalBytes: limits.expandedBytes
			})) {
				if (entry.type !== 'file') continue;
				files.push({
					path: entry.path,
					bytes: await drain(entry.body),
					mode: (entry.mode & 0o111) !== 0 ? '100755' : '100644'
				});
			}
		}
	} catch (error) {
		throw archiveError(error);
	}
	const found = files.find((f) => f.path === 'wp-includes/version.php');
	const version = found
		? /\$wp_version = '([^']+)'/.exec(new TextDecoder().decode(found.bytes))?.[1]
		: undefined;
	if (version === undefined) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${core.tarball} has no wp-includes/version.php`,
			{
				stage: 'extract',
				remedy: 'point the core at a WordPress source tarball'
			}
		);
	}
	if (version !== core.version) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`${core.tarball} is WordPress ${version}, not ${core.version}`,
			{ stage: 'verify', remedy: 'update the version to the release the tarball holds' }
		);
	}
	return files;
}

function archiveError(error: unknown): unknown {
	if (isBuildsmithError(error)) return error;
	if (error instanceof TarLimitError) {
		return new BuildsmithError('BudgetExhausted', error.message, {
			stage: 'extract',
			remedy: 'raise the budget or narrow the archive'
		});
	}
	return new BuildsmithError(
		'PolicyDenied',
		error instanceof Error ? error.message : String(error),
		{ stage: 'extract', remedy: 'use a plain gzip tar of the WordPress source', cause: error }
	);
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

function requirementWarnings(
	packages: readonly WordPressPackage[],
	core: string,
	php: string
): WordPressWarning[] {
	const warnings: WordPressWarning[] = [];
	for (const pkg of packages) {
		const { requires } = pkg;
		if (requires.php !== undefined && versionAtLeast(php, requires.php) === false) {
			warnings.push({
				package: pkg.slug,
				reason: `needs PHP ${requires.php}, the target runs PHP ${php}`
			});
		}
		if (
			requires.wordpress !== undefined &&
			versionAtLeast(core, requires.wordpress) === false
		) {
			warnings.push({
				package: pkg.slug,
				reason: `needs WordPress ${requires.wordpress}, the core is ${core}`
			});
		}
	}
	return warnings;
}

const hex = (bytes: number): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
		b.toString(16).padStart(2, '0')
	).join('');

/** Eight salts of 64 hex characters, one per constant, each from the platform CSPRNG. */
function salts(): Record<(typeof SALT_NAMES)[number], string> {
	const out = {} as Record<(typeof SALT_NAMES)[number], string>;
	for (const name of SALT_NAMES) out[name] = hex(32);
	return out;
}

/**
 * The text of `wp-config.php`, with the constants the worker's site harness writes. `home` and
 * `value` are PHP expressions: `value` renders each database and salt constant. A stock install
 * passes quoted literals, and a project passes reads from the environment.
 */
export function configText(home: string, prefix: string, value: (name: string) => string): string {
	return [
		'<?php',
		`define( 'DB_NAME', ${value('DB_NAME')} );`,
		`define( 'DB_USER', ${value('DB_USER')} );`,
		`define( 'DB_PASSWORD', ${value('DB_PASSWORD')} );`,
		`define( 'DB_HOST', ${value('DB_HOST')} );`,
		"define( 'DB_CHARSET', 'utf8mb4' );",
		"define( 'DB_COLLATE', '' );",
		...SALT_NAMES.map((name) => `define( '${name}', ${value(name)} );`),
		`$table_prefix = '${prefix}';`,
		`define( 'WP_HOME', ${home} );`,
		`define( 'WP_SITEURL', ${home} );`,
		"define( 'DISALLOW_FILE_MODS', true );",
		"define( 'DISABLE_WP_CRON', true );",
		"define( 'WP_HTTP_BLOCK_EXTERNAL', true );",
		"define( 'WP_DEBUG', true );",
		"define( 'WP_DEBUG_DISPLAY', false );",
		"if ( ! defined( 'ABSPATH' ) ) {",
		"\tdefine( 'ABSPATH', __DIR__ . '/' );",
		'}',
		"require_once ABSPATH . 'wp-settings.php';",
		''
	].join('\n');
}
