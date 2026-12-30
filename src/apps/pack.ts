import { perFilePack } from '../bake/pack';
import type { BakeInput, BakedFile } from '../bake/types';

const NEVER_SHIPPED = [
	/(^|\/)\.git(\/|$)/,
	// every dotenv and dev vars file but the committed templates
	/(^|\/)\.(env|dev\.vars)(?!\.(example|dist)$)([.\-_~][^/]*)?$/i,
	// composer, npm and git tokens
	/(^|\/)(auth\.json|\.npmrc|\.git-credentials)$/i,
	// symfony's decryption key, and passport and jwt signing keys
	/(^|\/)config\/secrets\/[^/]+\/[^/]+\.decrypt\.private\.php$/i,
	/(^|\/)storage\/[^/]+\.key$/i,
	/(^|\/)config\/jwt\/[^/]+\.pem$/i,
	/(^|\/)\.htpasswd$/i,
	// laravel's cached config holds the resolved key and database password
	/(^|\/)bootstrap\/cache\/config\.php$/i,
	// local data: databases and dumps, sessions, logs and data caches
	/^(?!(.*\/)?vendor\/).*\.(sqlite3?|db)(-(wal|shm|journal))?$/i,
	// dumps at any depth; laravel's schema and migration sql are code
	/^(?!(.*\/)?(vendor|database\/schema|migrations)\/).*\.sql(\.(gz|bz2|xz|zip))?$/i,
	// private uploads are data, and logs, sessions and data caches hold visitors'
	/(^|\/)storage\/app\/(?!public\/)/i,
	/(^|\/)storage\/(logs|framework\/(sessions|cache))\//i,
	/(^|\/)var\/(log|sessions)\//i
];

/**
 * The entries an application tree packs: all of it except VCS metadata and files that hold secrets,
 * which reach the app as bindings instead. `vendor/` ships as it sits in the checkout; nothing here
 * runs an installer.
 */
export function appEntries<T extends { path: string }>(entries: readonly T[]): T[] {
	return entries.filter((entry) => !NEVER_SHIPPED.some((pattern) => pattern.test(entry.path)));
}

/**
 * Packs the application tree the way the CMS packs write theirs, for the worker to mount as one
 * index and blob. Comments stay in: framework code reads docblock annotations at run time.
 */
export function appPack(input: BakeInput, name: string): Promise<BakedFile[]> {
	return perFilePack(input, name, {
		include: (path) => appEntries([{ path }]).length === 1,
		stripComments: false
	});
}
