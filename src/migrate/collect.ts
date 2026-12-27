import { CODE_DIRS } from './copy';
import { usage } from './errors';
import * as posix from './posix';
import { isCloudKeyName } from './secret-patterns';
import type { Transport } from './transport';

export type SkipReason = 'outside' | 'secret' | 'missing' | 'loop' | 'unreadable' | 'vendored';

/** A path the archive leaves out, relative to the archive's base. */
export interface Skipped {
	path: string;
	reason: SkipReason;
	/** where the link at `path` led */
	target?: string;
}

export interface ArchivePlan {
	/** one tar on stdout, or null when nothing asked for can be collected */
	command: string | null;
	/** the requested paths the archive holds */
	paths: string[];
	/** links the archive follows, with where each one leads */
	followed: { path: string; target: string }[];
	skipped: Skipped[];
}

export interface ArchiveRequest {
	/** the directory the archive's paths are relative to */
	base: string;
	paths: readonly string[];
	/** a link that leads outside this directory is not followed */
	projectRoot: string;
	/** further directories a link may lead into, such as a shared files directory */
	allow?: readonly string[] | undefined;
	gzip?: boolean | undefined;
}

const SECRET_NAMES = [
	/^\.env(\..+)?$/,
	/\.(key|p12|pfx)$/i,
	/^id_(rsa|dsa|ecdsa|ed25519)$/,
	/^(auth\.json|\.npmrc|\.htpasswd)$/
];
// drupal, wordpress and joomla site configuration
const SITE_CONFIG = /^((settings|wp-config)(\.[\w-]+)*|configuration)\.php(\..+|~)?$/;
// a shipped package may use these names for code
const PACKAGE_DIR =
	/(^|\/)(vendor|node_modules|core|modules|themes|profiles|libraries|components|plugins|templates)\//;
// public certificate bundles that libraries ship to verify servers
const CA_BUNDLE = /^(cacerts?|ca-bundle|ca-certificates|roots)\.pem$/i;

/**
 * Whether the file's name says it holds a credential. `path` is relative to the site, since the
 * directory a file sits in decides for configuration names and certificates.
 */
export function isSecretPath(path: string): boolean {
	const name = posix.basename(path);
	if (SITE_CONFIG.test(name)) return !PACKAGE_DIR.test(path);
	if (/\.pem$/i.test(name)) return !CA_BUNDLE.test(name) && !/(^|\/)vendor\//.test(path);
	return SECRET_NAMES.some((re) => re.test(name)) || isCloudKeyName(name);
}

const VENDORED = new Set(['node_modules', '.git']);
const PLAIN = /^[A-Za-z0-9._\-/]+$/;
// quoting cannot carry the first set, and tar reads the second as a pattern. U+FFFD is a byte that
// did not decode: an exclude written with it matches nothing, so the plan has to fail
const UNSAFE = /["\\$`\n\r\uFFFD]/;
const PATTERN = /[*?[\]]/;

function word(path: string): string {
	if (UNSAFE.test(path)) {
		throw usage(`cannot name ${JSON.stringify(path)} on the host`, 'rename it or remove it');
	}
	return PLAIN.test(path) ? path : `"${path}"`;
}

const within = (path: string, dir: string): boolean =>
	path === dir || path.startsWith(`${dir.replace(/\/$/, '')}/`);

/** as tar applies an unanchored exclude: the path, anything under it, at any depth */
const excludedBy = (path: string, exclude: string): boolean => `/${path}/`.includes(`/${exclude}/`);

// NUL separated, since a name may hold a newline
const namesOf = (listing: string): string[] => listing.split('\0').filter(Boolean);

/**
 * Plans one archive of `paths`, following the links that stay inside the project.
 *
 * `tar -h` alone follows a link to anything the ssh user can read, so every link is listed and
 * resolved first. What leads outside, holds a credential, is dead or loops is excluded by name and
 * returned in `skipped`. Nothing on the host is written.
 */
export async function planArchive(
	transport: Transport,
	request: ArchiveRequest
): Promise<ArchivePlan> {
	const followed: ArchivePlan['followed'] = [];
	const skipped: Skipped[] = [];
	const listed: string[] = [];
	const paths: string[] = [];

	const resolve = async (path: string): Promise<string | null> => {
		const got = await transport.exec(`readlink -f ${word(path)}`);
		return got.code === 0 ? got.stdout.replace(/\n$/, '') : null;
	};
	const roots: string[] = [];
	for (const dir of [request.projectRoot, ...(request.allow ?? [])]) {
		roots.push((await resolve(dir)) ?? dir);
	}

	/** a host path from inside its root, so the host's own directory names do not count */
	const fromRoot = (real: string): string => {
		const home = roots.find((root) => within(real, root));
		return home === undefined ? real : real.slice(home.replace(/\/$/, '').length + 1);
	};

	const walk = async (path: string, real: string, chain: string[]): Promise<void> => {
		const links = await transport.exec(`find ${word(real)} -type l -print0`);
		const files = await transport.exec(`find ${word(real)} -type f -print0`);
		if (links.code !== 0 || files.code !== 0) skipped.push({ path, reason: 'unreadable' });
		const inside = (found: string) => `${path}${found.slice(real.length)}`;
		/** reports the vendored directory `at` sits in, once */
		const vendored = (at: string): boolean => {
			const parts = at.split('/');
			const i = parts.findIndex((part) => VENDORED.has(part));
			if (i === -1) return false;
			const top = parts.slice(0, i + 1).join('/');
			if (!skipped.some((s) => s.path === top))
				skipped.push({ path: top, reason: 'vendored' });
			return true;
		};
		for (const found of namesOf(files.stdout)) {
			const at = inside(found);
			if (vendored(at)) continue;
			// a linked directory shows its files under the link's name, so both places are judged
			if (isSecretPath(at) || isSecretPath(fromRoot(found)))
				skipped.push({ path: at, reason: 'secret' });
			else listed.push(at);
		}
		for (const found of namesOf(links.stdout)) {
			const at = inside(found);
			if (!vendored(at)) await follow(at, found, [...chain, posix.dirname(found)]);
		}
	};

	/** `source` is the host path of the entry the archive will call `path` */
	const follow = async (path: string, source: string, chain: string[]): Promise<void> => {
		const real = await resolve(source);
		if (real === null) {
			skipped.push({ path, reason: 'missing' });
			return;
		}
		const skip = (reason: SkipReason) => skipped.push({ path, reason, target: real });
		if (!roots.some((root) => within(real, root))) return void skip('outside');
		const kind = await transport.exec(`find ${word(real)} -maxdepth 0 -type d`);
		if (kind.code !== 0) return void skip('missing');
		const isDirectory = kind.stdout.trim() !== '';
		if (isSecretPath(path) || (!isDirectory && isSecretPath(fromRoot(real))))
			return void skip('secret');
		if (isDirectory && chain.some((dir) => within(dir, real))) return void skip('loop');
		if (real !== source) followed.push({ path, target: real });
		if (isDirectory) await walk(path, real, chain);
		else listed.push(path);
	};

	const base = (await resolve(request.base)) ?? request.base;
	for (const path of request.paths) {
		const source = posix.join(base, path);
		const present = await transport.exec(`find ${word(source)} -maxdepth 0`);
		if (present.code !== 0) {
			if (!/No such file|Not a directory/i.test(present.stderr)) {
				skipped.push({ path, reason: 'unreadable' });
			}
			continue;
		}
		const before = skipped.length;
		await follow(path, source, [posix.dirname(source)]);
		if (!skipped.slice(before).some((s) => s.path === path && s.reason !== 'unreadable')) {
			paths.push(path);
		}
	}

	// a requested path that was refused is simply not named; excluding it would match deeper ones
	const excludes = skipped
		.filter((s) => s.reason !== 'vendored' && s.reason !== 'unreadable')
		.map((s) => s.path)
		.filter((path) => !request.paths.includes(path));
	for (const exclude of excludes) {
		if (PATTERN.test(exclude)) {
			throw usage(`cannot exclude ${JSON.stringify(exclude)} from the archive`, 'rename it');
		}
	}
	// an exclude also matches deeper down, and what that takes with it is reported too
	for (const path of listed) {
		const by = skipped.find((s) => excludes.includes(s.path) && excludedBy(path, s.path));
		if (by !== undefined) skipped.push({ path, reason: by.reason });
	}

	const command =
		paths.length === 0
			? null
			: [
					`tar ${request.gzip === true ? '-czhf' : '-chf'} - -C ${word(base)}`,
					...[...VENDORED, ...excludes].map((path) => `--exclude=${word(path)}`),
					'--',
					...paths.map(word)
				].join(' ');
	skipped.sort((a, b) => a.path.localeCompare(b.path));
	followed.sort((a, b) => a.path.localeCompare(b.path));
	return { command, paths, followed, skipped };
}

export interface CodeSite {
	docroot: string;
	/** the directory holding composer.json, which is the docroot or its parent */
	composerRoot: string | null;
	/** the directory names under `sites/` whose own code travels too */
	siteDirs: readonly string[];
}

/**
 * Plans one archive of a site's code, laid out as an upload of the project.
 *
 * `vendor/` and core are left to the target, which installs them from `composer.lock`.
 */
export async function planCodeArchive(
	transport: Transport,
	site: CodeSite,
	options: { allow?: readonly string[] | undefined; gzip?: boolean | undefined } = {}
): Promise<ArchivePlan> {
	const root = site.composerRoot ?? site.docroot;
	const prefix = site.docroot === root ? '' : `${site.docroot.slice(root.length + 1)}/`;
	const perSite = ['modules', 'themes', 'libraries'];
	return planArchive(transport, {
		base: root,
		projectRoot: root,
		paths: [
			...CODE_DIRS.map((dir) => `${prefix}${dir}`),
			...['all', ...site.siteDirs].flatMap((name) =>
				perSite.map((dir) => `${prefix}sites/${name}/${dir}`)
			),
			'composer.json',
			'composer.lock'
		],
		...options
	});
}
