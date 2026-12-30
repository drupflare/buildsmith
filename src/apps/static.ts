import { type AssetRules, bakeAssets } from '../bake/assets';
import type { PlanEntry } from '../bake/payload';
import type { BakeInput, BakedFile } from '../bake/types';
import { BuildsmithError } from '../core/errors';
import { FRAMEWORKS } from '../frameworks/index';

/** The public tree a deploy serves at its root: no PHP, no dotfile, and no runtime uploads. */
export const APP_STATIC_RULES: AssetRules = {
	under: ['public/'],
	serve: /./,
	skip: [/\.php$/i, /(^|\/)\.[^/]*(\/|$)/, /^public\/storage\//]
};

/**
 * Top-level names the deploy already serves or writes into `assets/`. A public directory or file
 * with one of these names would collide with it, so the bake refuses it. Mirrors the allowlist in
 * `worker/assets/.assetsignore`.
 */
const RESERVED_ROOTS: ReadonlySet<string> = new Set([
	...FRAMEWORKS,
	'wordpress-site',
	'joomla-site',
	'phpbb-site',
	'core',
	'modules',
	'themes',
	'agg',
	'drupal-pf',
	'drupal-opc',
	'drupal-sql',
	'bootimage',
	'robots.txt',
	'driver.json',
	'anachron.json',
	'prefill.json',
	'assets.manifest',
	'box.vars',
	'spool-sw.js',
	'.spool',
	'.assetsignore'
]);
const RESERVED_LOWER: ReadonlySet<string> = new Set(
	[...RESERVED_ROOTS].map((n) => n.toLowerCase())
);

/** a glob, a control character, an edge space, or a name the rule syntax reads as something else */
const UNSAFE_NAME = /[*?[\]\\\x00-\x1f\x7f]|^\s|\s$/;

export const APP_STATIC_BEGIN = '# buildsmith app-static begin';
export const APP_STATIC_END = '# buildsmith app-static end';

/** the managed block in `assets/.assetsignore`; the markers count only as whole lines */
const BLOCK = new RegExp(`^${APP_STATIC_BEGIN}$[\\s\\S]*?^${APP_STATIC_END}$\\n?`, 'm');

/**
 * Refuses a public name the allowlist cannot carry as a literal path. Enforced where the block is
 * written too, so no caller can skip it.
 *
 * @throws {BuildsmithError} Conflict naming the name
 */
function assertLiteralName(name: string): void {
	if (
		name === '' ||
		name === '.' ||
		name === '..' ||
		name.startsWith('!') ||
		name.startsWith('#') ||
		name.includes(APP_STATIC_BEGIN) ||
		name.includes(APP_STATIC_END) ||
		UNSAFE_NAME.test(name)
	) {
		throw new BuildsmithError(
			'Conflict',
			`public/ has ${JSON.stringify(name)}, which the allowlist cannot carry as a literal name`,
			{ stage: 'plan', remedy: 'rename the public/ directory or file' }
		);
	}
}

export interface AppStaticRoots {
	dirs: string[];
	files: string[];
}

/**
 * The files of an application's public tree, at the paths the deploy serves them: `css/app.css` for
 * `public/css/app.css`. Only regular files ship; a symlink (the `public/storage` link) never does.
 */
export async function appStaticFiles(input: BakeInput): Promise<BakedFile[]> {
	const files = await bakeAssets(input, APP_STATIC_RULES);
	return files.map((file) => ({ ...file, path: file.path.slice('public/'.length) }));
}

/** The top-level directories and root files a set of served paths covers, each sorted once. */
export function appStaticRoots(files: readonly { path: string }[]): AppStaticRoots {
	const dirs = new Set<string>();
	const roots = new Set<string>();
	for (const { path } of files) {
		const slash = path.indexOf('/');
		if (slash === -1) roots.add(path);
		else dirs.add(path.slice(0, slash));
	}
	return { dirs: [...dirs].sort(), files: [...roots].sort() };
}

/**
 * Refuses a public directory or file whose top-level name the deploy already serves or writes.
 *
 * @throws {BuildsmithError} Conflict naming each colliding root
 */
export function refuseReservedRoots(files: readonly { path: string }[]): void {
	const { dirs, files: roots } = appStaticRoots(files);
	const names = [...dirs, ...roots];
	for (const name of names) assertLiteralName(name);
	const clashes = names.filter((name) => RESERVED_LOWER.has(name.toLowerCase()));
	if (clashes.length === 0) return;
	throw new BuildsmithError(
		'Conflict',
		`public/ has ${clashes.join(', ')}, which the deploy already serves or writes`,
		{ stage: 'plan', remedy: 'rename the public/ directory or file' }
	);
}

/** The managed block that un-ignores each app root in `assets/.assetsignore`. */
export function appStaticIgnoreBlock(roots: AppStaticRoots): string {
	for (const name of [...roots.dirs, ...roots.files]) assertLiteralName(name);
	const lines = [
		...roots.dirs.map((dir) => `!/${dir}/`),
		...roots.files.map((file) => `!/${file}`)
	];
	return [APP_STATIC_BEGIN, ...lines, APP_STATIC_END].join('\n') + '\n';
}

/** Puts `block` in an ignore file's text, replacing the block an earlier bake left there. */
export function withAppStaticBlock(ignore: string, block: string): string {
	if (BLOCK.test(ignore)) return ignore.replace(BLOCK, () => block);
	const separator = ignore === '' || ignore.endsWith('\n') ? '' : '\n';
	return ignore + separator + block;
}

/** The payload plan entries the managed block names, so the payload carries what the edge serves. */
export function appStaticPlan(ignore: string): PlanEntry[] {
	const block = BLOCK.exec(ignore)?.[0] ?? '';
	return block
		.split('\n')
		.filter((line) => line.startsWith('!/'))
		.map((line) => {
			const rest = line.slice(2);
			return rest.endsWith('/')
				? { path: `assets/${rest.slice(0, -1)}`, dir: true }
				: { path: `assets/${rest}` };
		});
}
