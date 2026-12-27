import { packMember } from '../../bake/pack';
import { isCloudKeyName } from '../../migrate/secret-patterns';
import type { LazyPackEntry } from '../../storage/lazy-pack';

/** Files a browser fetches from the asset layer; PHP never opens them. */
export const BROWSER_ONLY =
	/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|eot|css|js|map|md|txt|po|sql|dist|lock)$/i;

/** A directory core lists with `scandir()`, keyed on the module whose code does the listing. */
export const SCANNED_DIRECTORIES: Record<string, string> = {
	'core/modules/ckeditor5/': 'core/assets/vendor/ckeditor5/ckeditor5-dll/translations/'
};

const isTest = (p: string) => p.includes('/tests/') || p.includes('/Tests/');

/** A glob's `*` and `**` never match a dot-named segment, so completion skips them. */
const globbed = (p: string) => !isTest(p) && !p.split('/').some((s) => s.startsWith('.'));

// version control, credentials, key files, databases and a settings file other than settings.php
const PRIVATE =
	/(?:^|\/)(?:\.git|\.svn|\.hg)\/|(?:^|\/)(?:\.env(?:\.[^/]*)?|auth\.json|\.npmrc|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)|settings\.[\w.-]+\.php|settings\.php(?:\.[^/]*|~))$|\.(?:sqlite3?|db|pem|key|p12|pfx)$/i;
// what a site's visitors uploaded; compiled twig is the one part of it the runtime reads
const UPLOADS = /(?:^|\/)sites\/[^/]+\/files\/(?!php\/twig\/)/;

// database dumps, backups and archives
const DUMPS =
	/\.(?:sql|mysql|pgsql|dump|bak|old|orig|swp)(?:\.[^/]*)?$|\.(?:gz|tgz|bz2|xz|zst|zip|tar|7z|rar)$/i;
// exported configuration and private files; a renamed default sits under the uploads
const SITE_DATA =
	/^(?:config(?:_[^/]+)?|private)\/|(?:^|\/)config(?:_[^/]+)?\/(?:sync|staging)\/|(?:^|\/)sites\/[^/]+\/(?:config|private)\//i;

// a site folder ships only what is named here, since its secrets have no fixed file name
const SITES = /^(?:(?:web|docroot|html)\/)?sites\//;
const SITE_FILES =
	/(?:^|\/)sites\/(?:default\/(?:(?:default\.)?settings\.php|(?:default\.)?services\.yml|files\/php\/twig\/.+)|(?:default|all)\/(?:modules|themes|libraries|profiles)\/.+|development\.services\.yml|sites\.php|example\.[\w.]+)$/;
const ROOT_SETTINGS = /^(?!default\.settings\.php$)[^/]+[.-]settings\.php$/i;

/** Whether a file may go in the pack, which is served to anyone who asks for it. */
const shippable = (p: string) =>
	(!SITES.test(p) || SITE_FILES.test(p)) &&
	!ROOT_SETTINGS.test(p) &&
	!PRIVATE.test(p) &&
	!isCloudKeyName(p.slice(p.lastIndexOf('/') + 1)) &&
	!UPLOADS.test(p) &&
	!DUMPS.test(p) &&
	!SITE_DATA.test(p);

/**
 * Every file of a tree, for a first pack with no trace. Browser-only files and tests are left out;
 * `.svg` stays because Twig inlines it. Credentials, databases and uploads never ship.
 */
export function drupalFullSet(tree: readonly string[]): string[] {
	const paths = tree
		.filter((p) => !isTest(p) && !p.startsWith('tests/'))
		.filter((p) => !p.includes('/node_modules/') && !p.includes('/.git/'))
		// the root lock says what the runtime carries, which a delivery reads from the pack
		.filter((p) => p === 'composer.lock' || !BROWSER_ONLY.test(p));
	// php stats these even though a browser fetches them, so they pack like the traced set does
	const found = [...sdcSiblings(paths, new Set(tree)), ...scannedFiles(paths, tree)];
	return [...new Set([...paths, ...found])].filter(shippable).sort();
}

/**
 * The files a request can reach, completed from a trace. The trace names what ran; this adds what
 * a trace cannot see: whole vendor and core packages it touched, exception classes, info files,
 * data files, every contrib module, the polyfills, component stylesheets, scanned directories and
 * composer's `files` autoload list.
 *
 * @param tree
 *   Every file path in the tree, tree-relative.
 * @param trace
 *   The paths the traced run opened.
 * @param autoloadFiles
 *   The text of `vendor/composer/autoload_files.php`, when the tree has one.
 */
export function drupalTraceSet(
	tree: readonly string[],
	trace: readonly string[],
	autoloadFiles?: string
): string[] {
	const known = new Set(tree);
	const profiled = trace.filter((p) => !p.startsWith('/'));
	const out = new Set<string>(profiled.filter((p) => known.has(p)));
	const add = (pred: (p: string) => boolean) => {
		for (const p of tree) if (pred(p) && globbed(p)) out.add(p);
	};

	const units = new Set<string>();
	for (const p of profiled) {
		const unit = p.match(/^(vendor\/[^/]+\/[^/]+)\//)?.[1];
		if (unit) units.add(unit);
	}
	for (const unit of units) add((p) => p.startsWith(`${unit}/`) && !BROWSER_ONLY.test(p));

	add((p) => /^vendor\/(?:.*\/)?[^/]*\.php$/.test(p));
	for (const p of tree) {
		if (/^vendor\/symfony\/polyfill-[^/]+\/(?:.*\/)?[^/]*\.php$/.test(p)) {
			if (globbed(p)) out.add(p);
		}
		if (/^core\/includes\/(?:.*\/)?[^/]*\.(?:php|inc)$/.test(p) && globbed(p)) out.add(p);
	}
	add((p) => /^core\/(?:.*\/)?Exception\/[^/]*\.php$/.test(p));
	add((p) => /^core\/(?:.*\/)?[^/]*Exception\.php$/.test(p));
	add((p) => /(?:^|\/)[^/]*\.info\.yml$/.test(p));
	add((p) => /(?:^|\/)[^/]*\.(?:yml|yaml|twig)$/.test(p) && !p.includes('/node_modules/'));
	add((p) => p.startsWith('modules/contrib/') && !BROWSER_ONLY.test(p));

	const traced = new Set(profiled);
	let paths = [...out].filter((p) => !p.startsWith('sites/default/files/') || traced.has(p));
	paths = [...new Set([...paths, ...sdcSiblings(paths, known)])];
	paths = [...new Set([...paths, ...scannedFiles(paths, tree)])];
	if (autoloadFiles !== undefined) {
		const have = new Set(paths);
		for (const entry of composerAutoloadFiles(autoloadFiles)) {
			if (have.has(entry) || !known.has(entry)) continue;
			const unit = entry.match(/^(vendor\/[^/]+\/[^/]+)\//)?.[1];
			if (unit === undefined) {
				have.add(entry);
				continue;
			}
			for (const p of tree) {
				if (p.startsWith(`${unit}/`) && p.endsWith('.php') && globbed(p)) have.add(p);
			}
		}
		paths = [...have];
	}
	return paths.filter(shippable).sort();
}

/** The stylesheet and script a single-directory component owns; PHP stats for them. */
export function sdcSiblings(paths: readonly string[], known: ReadonlySet<string>): string[] {
	const found = new Set<string>();
	for (const path of paths) {
		if (!path.endsWith('.component.yml')) continue;
		const stem = path.slice(0, -'.component.yml'.length);
		if (!stem.includes('/')) continue;
		for (const ext of ['css', 'js']) {
			if (known.has(`${stem}.${ext}`)) found.add(`${stem}.${ext}`);
		}
	}
	return [...found].sort();
}

/** The files directly inside each scanned directory whose module is in the set. */
function scannedFiles(paths: readonly string[], tree: readonly string[]): string[] {
	const found = new Set<string>();
	for (const [module, dir] of Object.entries(SCANNED_DIRECTORIES)) {
		if (!paths.some((p) => p.startsWith(module))) continue;
		for (const p of tree) {
			if (p.startsWith(dir) && !p.slice(dir.length).includes('/')) found.add(p);
		}
	}
	return [...found].sort();
}

/** Every path composer's autoloader requires before any class resolves, tree-relative. */
export function composerAutoloadFiles(source: string): string[] {
	const found = new Set<string>();
	for (const [, base, rest] of source.matchAll(/\$(vendorDir|baseDir) \. '([^']+)'/g)) {
		const path = `${base === 'vendorDir' ? 'vendor' : ''}${rest}`.replace(/^\/+/, '');
		if (path !== '') found.add(path);
	}
	return [...found].sort();
}

/**
 * The `VERSIONS_HASH` that `vendor/drupal/DrupalInstalled.php` carries in a packed tree, or
 * `undefined` when the pack has no such file. The packed `cache_container` row is keyed to it.
 */
export async function versionsHash(
	index: readonly LazyPackEntry[],
	blob: Uint8Array
): Promise<string | undefined> {
	const bytes = await packMember(index, blob, 'vendor/drupal/DrupalInstalled.php');
	if (bytes === null) return undefined;
	return /VERSIONS_HASH\s*=\s*'([0-9a-f]+)'/.exec(new TextDecoder().decode(bytes))?.[1];
}
