import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { driverIdentity } from '../../bake/driver';
import { packMember } from '../../bake/pack';
import { scrubSecrets } from '../../bake/scrub';
import { bakeSql } from '../../bake/sql';
import { drupalSqlRules } from '../../cms/drupal/sql-rules';
import { BuildsmithError } from '../../core/errors';
import { CREDENTIAL_PATTERNS } from '../../migrate/secret-patterns';
import type { LazyPackEntry } from '../../storage/lazy-pack';
import { writeRuntime, type RuntimeWriteReport } from './runtime-dir';
import { openSqliteReader } from './sqlite-reader';

const DATABASE = 'assets/drupal/site.sqlite';
const DRIVER = 'assets/driver.json';
const INSTALL_FILE = 'modules/custom/drupflare/drupflare.install';
const CONTAINER = 'src/ops/container-digest.ts';

/** The per-file packs a checkout can hold, without their `.pf.json` and `.pf.bin` endings. */
const PACKS = [
	'assets/drupal-pf/core',
	'assets/wordpress/pf/core',
	'assets/joomla/pf/core'
] as const;

function needed(root: string, path: string): string {
	const full = join(root, path);
	if (existsSync(full)) return full;
	throw new BuildsmithError('Unsatisfiable', `the checkout has no ${path}`, {
		stage: 'layout',
		remedy: 'run `bun run hydrate` in the checkout'
	});
}

/**
 * Rebuilds `assets/drupal-sql`, the statements a new site replays, from a worker checkout's
 * `assets/drupal/site.sqlite`. Run it after changing that database. The database is read in place,
 * so writes still in its `-wal` file are included, and chunks of the old database are removed.
 *
 * @throws {BuildsmithError} `Unsatisfiable` when the checkout lacks the database or the driver map,
 *   and `PolicyDenied` when a chunk would carry a hash salt.
 *
 * @example
 * ```ts
 * const report = await repackDrupalSql(process.cwd());
 * console.log(report.written.length, report.removed.length);
 * ```
 */
export async function repackDrupalSql(root: string): Promise<RuntimeWriteReport> {
	const database = needed(root, DATABASE);
	const driverJson = readFileSync(needed(root, DRIVER));
	const driverMap = JSON.parse(driverJson.toString('utf8')) as Record<string, string>;
	const installSource = driverMap[INSTALL_FILE];
	if (installSource === undefined) {
		throw new BuildsmithError('Unsatisfiable', `${DRIVER} does not carry ${INSTALL_FILE}`, {
			stage: 'layout',
			remedy: 'run `bun run hydrate` in the checkout'
		});
	}
	// the digest the checkout's packed container was baked with, else the driver's own
	const recorded = existsSync(join(root, CONTAINER))
		? /PACKED_CONTAINER_DIGEST: string = '([0-9a-f]+)'/.exec(
				readFileSync(join(root, CONTAINER), 'utf8')
			)?.[1]
		: undefined;
	const reader = await openSqliteReader(database);
	try {
		const chunks = await bakeSql(reader, {
			rules: drupalSqlRules({
				driverDigest: recorded ?? driverIdentity(driverJson).digest,
				installSource
			}),
			sourceBytes: statSync(database).size
		});
		const files = chunks.map((file) => ({ ...file, path: `assets/drupal-sql/${file.path}` }));
		return writeRuntime(root, scrubSecrets(files).files, {
			owned: [{ path: 'assets/drupal-sql', dir: true }]
		});
	} finally {
		reader.close();
	}
}

/** What {@link checkPackSecrets} found. `found` names files, never the secret. */
export interface PackSecretReport {
	/** the packs that were read */
	packs: string[];
	/** files inflated and searched */
	checked: number;
	found: { pack: string; path: string; kind: string }[];
}

/**
 * Searches every file in a checkout's built packs for a Drupal hash salt, which would be shared by
 * every site deployed from them.
 *
 * @throws {BuildsmithError} `Unsatisfiable` when the checkout holds no pack, so a missing build is
 *   never reported as clean.
 *
 * @example
 * ```ts
 * const { found } = await checkPackSecrets(process.cwd());
 * if (found.length > 0) process.exit(1);
 * ```
 */
export async function checkPackSecrets(root: string): Promise<PackSecretReport> {
	const salt = CREDENTIAL_PATTERNS.find((pattern) => pattern.id === 'hash-salt')!;
	const decoder = new TextDecoder('windows-1252');
	const report: PackSecretReport = { packs: [], checked: 0, found: [] };
	for (const pack of PACKS) {
		const [index, blob] = [join(root, `${pack}.pf.json`), join(root, `${pack}.pf.bin`)];
		if (!existsSync(index) || !existsSync(blob)) continue;
		report.packs.push(pack);
		const bytes = readFileSync(blob);
		for (const entry of JSON.parse(readFileSync(index, 'utf8')) as LazyPackEntry[]) {
			const content = (await packMember([entry], bytes, entry.p))!;
			report.checked++;
			if (salt.re.test(decoder.decode(content))) {
				report.found.push({ pack, path: entry.p, kind: salt.kind });
			}
		}
	}
	if (report.packs.length === 0) {
		throw new BuildsmithError('Unsatisfiable', 'the checkout holds no built pack to check', {
			stage: 'layout',
			remedy: 'run `bun run hydrate` in the checkout'
		});
	}
	return report;
}
