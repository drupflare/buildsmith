import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import {
	CATALOG_FILE,
	formatCatalog,
	installRowsOf,
	parseCatalog,
	type CertifiedBuild
} from '../src/bake/catalog';
import { buildPayload, type PayloadCms } from '../src/bake/payload';
import type { BakedFile } from '../src/bake/types';
import { wordpressCoreOf } from '../src/cms/wordpress/source';
import { parseLock } from '../src/composer/lock';
import { sha256Hex } from '../src/core/hash';
import { FIXTURE_PROFILES, fixtureRequest, type CorpusFixture } from '../src/project/fixture';

/**
 * Packs baked worker checkouts into certified-build tarballs and a `builds.json` catalog in a local
 * directory. Uploads nothing.
 *
 *   bun scripts/publish-builds.ts --corpus ../worker/config/corpus.yml --out <dir> \
 *     [--certified <json>] [--extras <json>] drupal-standard=<cache>/checkouts/<commit>
 *
 * `--extras` maps a lane id to what the checkout does not hold: `databaseBytes` and `patchesFailed`.
 *
 * Every lane is listed with its status. A lane named on the command line that cannot publish stops
 * the run before anything is written.
 */

type Cms = PayloadCms;

const execFileAsync = promisify(execFile);

interface Lane {
	id: string;
	cms: Cms;
	title: string;
	description: string;
	profile?: string;
	template?: string;
	/** why the lane cannot publish, when it is known not to */
	blocked?: string;
}

interface Certification {
	passed: number;
	rows: number;
	date: string;
}

/** the worker's interpreter files the payload carries, first candidate present wins */
const GLUE = [
	'.interp/php8.5-worker.unified.mjs',
	'.interp/php8.5-worker.tuned.mjs',
	'.interp/php8.5-worker.mjs'
];
const WASM = ['.interp/php8.5.unified.wasm', '.interp/php8.5.tuned.wasm', '.interp/php8.5.wasm'];

/** display names of the distributions the corpus lists */
const TITLES: Record<string, string> = {
	thunder: 'Thunder',
	farmos: 'farmOS',
	yusaopeny: 'Open Y',
	varbase: 'Varbase',
	govcms: 'GovCMS',
	open_social: 'Open Social',
	droopler: 'Droopler',
	openintranet: 'Open Intranet'
};

/** the top-level asset roots each CMS owns; a lane's payload leaves the other CMSes' out */
const CMS_ROOTS: Record<Cms, string> = {
	drupal: 'assets/drupal',
	wordpress: 'assets/wordpress',
	joomla: 'assets/joomla'
};

function lanesOf(repos: readonly CorpusFixture[]): Lane[] {
	const lanes: Lane[] = [
		{
			id: 'drupal-standard',
			cms: 'drupal',
			title: 'Drupal standard',
			description: 'A Drupal site on the standard profile, installed and ready to boot.',
			profile: 'standard'
		}
	];
	for (const repo of repos) {
		const request = fixtureRequest(repo, { phpVersion: '', extensions: {} });
		const title = TITLES[repo.id] ?? repo.id;
		const lane: Lane = {
			id: repo.id.replace(/_/g, '-'),
			cms: 'drupal',
			title,
			description: `The ${title} distribution, installed and ready to boot.`
		};
		if (!request.ok) lane.blocked = request.why;
		else if (request.kind === 'repository')
			lane.blocked = `${repo.id} installs its own composer project (install: project); bakeRuntime takes no project input`;
		else {
			const known = FIXTURE_PROFILES[repo.id]!;
			lane.profile = known.profile;
			if (known.template) lane.template = known.template;
		}
		lanes.push(lane);
	}
	lanes.push({
		id: 'wordpress-standard',
		cms: 'wordpress',
		title: 'WordPress',
		description: 'A WordPress site with the default install, ready to boot.',
		profile: 'default'
	});
	lanes.push({
		id: 'joomla-standard',
		cms: 'joomla',
		title: 'Joomla',
		description: 'A Joomla site with the default install, ready to boot.',
		blocked: 'no version reader or install profile for Joomla yet'
	});
	return lanes;
}

function flag(args: readonly string[], name: string): string | undefined {
	const at = args.indexOf(`--${name}`);
	return at < 0 ? undefined : args[at + 1];
}

/** every file under `rel` in the checkout, skipping the roots another CMS owns */
function walk(abs: string, rel: string, skip: readonly string[], out: BakedFile[]): void {
	if (!existsSync(abs)) return;
	for (const name of readdirSync(abs)) {
		const full = join(abs, name);
		const path = `${rel}/${name}`;
		if (skip.some((root) => path.startsWith(root))) continue;
		if (statSync(full).isDirectory()) walk(full, path, skip, out);
		else out.push({ path, bytes: new Uint8Array(readFileSync(full)) });
	}
}

/** the files a lane's payload is built from: its assets and the interpreter the worker loads */
function payloadInputs(dir: string, cms: Cms) {
	const skip = Object.entries(CMS_ROOTS)
		.filter(([name]) => name !== cms)
		.map(([, root]) => root);
	const files: BakedFile[] = [];
	walk(join(dir, 'assets'), 'assets', skip, files);
	const interpreter: string[] = [];
	for (const candidates of [GLUE, WASM]) {
		const path = candidates.find((p) => existsSync(join(dir, p)));
		if (path !== undefined) interpreter.push(path);
	}
	for (const path of interpreter) {
		files.push({ path, bytes: new Uint8Array(readFileSync(join(dir, path))) });
	}
	return { files, interpreter };
}

/** the drupal/core version the checkout's composer.lock pins, the tree the bake fetches */
function drupalVersion(dir: string): string {
	const lock = JSON.parse(readFileSync(join(dir, 'composer.lock'), 'utf8')) as {
		packages?: { name: string; version: string }[];
	};
	const core = lock.packages?.find((p) => p.name === 'drupal/core');
	if (core === undefined) throw new Error(`${dir}/composer.lock pins no drupal/core`);
	return core.version.replace(/^v/, '');
}

/** the core version a lane's bake fetched, read the way bakeRuntime reads it */
function cmsVersionOf(cms: Cms, dir: string): string {
	if (cms === 'drupal') return drupalVersion(dir);
	const lock = parseLock(JSON.parse(readFileSync(join(dir, 'composer.lock'), 'utf8')));
	return wordpressCoreOf(lock).version;
}

function commitOf(dir: string): string {
	const commit = /^([0-9a-f]{40})(?:-|$)/.exec(basename(dir))?.[1];
	if (commit === undefined)
		throw new Error(`${dir} is not a bake checkout; pass the checkouts/<commit> directory`);
	return commit;
}

/** the pins a bake wrote into the checkout's generated modules, read back as the worker builds them */
function pinsOf(
	dir: string
): Pick<CertifiedBuild, 'corePack' | 'wordpressPack' | 'containerDigest'> {
	const core = readFileSync(join(dir, 'src/ops/generated/core-pack.ts'), 'utf8');
	const container = readFileSync(join(dir, 'src/ops/container-digest.ts'), 'utf8');
	const pack = (prefix: string) => {
		const digest = new RegExp(`${prefix}_PACK_DIGEST = '([0-9a-f]{64})'`).exec(core)?.[1];
		const length = new RegExp(`${prefix}_PACK_LENGTH = (\\d+)`).exec(core)?.[1];
		return digest && length ? { digest, length: Number(length) } : undefined;
	};
	const containerDigest = /PACKED_CONTAINER_DIGEST: string = '([0-9a-f]+)'/.exec(container)?.[1];
	const corePack = pack('CORE');
	const wordpressPack = pack('WORDPRESS');
	return {
		...(corePack ? { corePack } : {}),
		...(wordpressPack ? { wordpressPack } : {}),
		...(containerDigest ? { containerDigest } : {})
	};
}

function driverDigestOf(dir: string): string {
	const text = readFileSync(join(dir, 'src/ops/driver-digest.ts'), 'utf8');
	const digest = /DRIVER_DIGEST = '([0-9a-f]+)'/.exec(text)?.[1];
	if (digest === undefined) throw new Error(`${dir} declares no DRIVER_DIGEST`);
	return digest;
}

/** what a bake and its install record that the checkout does not hold, keyed by lane in `--extras` */
interface Extras {
	databaseBytes?: number;
	patchesFailed?: { package: string; patch: string }[];
}

/** the rows the database replay inserts, from the baked SQL chunks in the checkout */
function installRowsIn(dir: string): number {
	const chunks = join(dir, 'assets/drupal-sql');
	if (!existsSync(chunks)) throw new Error(`${dir} holds no baked SQL chunks`);
	return readdirSync(chunks)
		.filter((name) => name.endsWith('.json'))
		.reduce((rows, name) => rows + installRowsOf(readFileSync(join(chunks, name), 'utf8')), 0);
}

async function publishOne(
	lane: Lane,
	dir: string,
	certified: Certification | undefined,
	extra: Extras | undefined,
	out: string
): Promise<CertifiedBuild> {
	const commit = commitOf(dir);
	const releaseId = `${lane.id}-${commit.slice(0, 12)}`;
	const { files, interpreter } = payloadInputs(dir, lane.cms);
	const { tarball } = await buildPayload({
		release: lane.id,
		cms: lane.cms,
		commit,
		interpreter,
		files
	});
	if (lane.profile === undefined) throw new Error(`${lane.id}: no install profile for this lane`);
	const entry: CertifiedBuild = {
		id: lane.id,
		cms: lane.cms,
		title: lane.title,
		description: lane.description,
		cmsVersion: cmsVersionOf(lane.cms, dir),
		profile: lane.profile,
		...(lane.template ? { template: lane.template } : {}),
		workerCommit: commit,
		driverDigest: driverDigestOf(dir),
		releaseId,
		...pinsOf(dir),
		path: `${releaseId}.tar.gz`,
		sha256: sha256Hex(tarball),
		bytes: tarball.byteLength,
		built: new Date().toISOString().slice(0, 10),
		...(certified ? { certified } : {}),
		...(lane.cms === 'drupal' ? { installRows: installRowsIn(dir) } : {}),
		...(extra?.databaseBytes !== undefined ? { databaseBytes: extra.databaseBytes } : {}),
		...(extra?.patchesFailed !== undefined ? { patchesFailed: extra.patchesFailed } : {})
	};
	writeFileSync(join(out, entry.path), tarball);
	await execFileAsync(
		process.execPath,
		[
			join(import.meta.dir, 'bundle-release.ts'),
			'--checkout',
			dir,
			'--commit',
			commit,
			'--name',
			lane.id,
			'--out',
			out
		],
		{ maxBuffer: 16 * 1024 * 1024 }
	);
	return entry;
}

async function main(args: readonly string[]) {
	const corpusPath = flag(args, 'corpus');
	const outDir = flag(args, 'out');
	if (corpusPath === undefined || outDir === undefined)
		throw new Error('pass --corpus <worker>/config/corpus.yml and --out <dir>');
	const corpus = parseYaml(readFileSync(corpusPath, 'utf8')) as { repos: CorpusFixture[] };
	const lanes = lanesOf(corpus.repos);
	const certifiedPath = flag(args, 'certified');
	const certifications: Record<string, Certification> = certifiedPath
		? JSON.parse(readFileSync(certifiedPath, 'utf8'))
		: {};
	const extrasPath = flag(args, 'extras');
	const extras: Record<string, Extras> = extrasPath
		? JSON.parse(readFileSync(extrasPath, 'utf8'))
		: {};

	const requested = args
		.filter((a) => /^[a-z0-9-]+=/.test(a))
		.map((a) => {
			const eq = a.indexOf('=');
			const lane = lanes.find((l) => l.id === a.slice(0, eq));
			if (lane === undefined) throw new Error(`no lane ${a.slice(0, eq)}`);
			if (lane.blocked !== undefined)
				throw new Error(`${lane.id} cannot publish: ${lane.blocked}`);
			return { lane, dir: resolve(a.slice(eq + 1)) };
		});

	console.log('lane\tstatus\tdetail');
	for (const lane of lanes) {
		const asked = requested.some((r) => r.lane === lane);
		const status = lane.blocked ? 'blocked' : asked ? 'publish' : 'not requested';
		console.log(`${lane.id}\t${status}\t${lane.blocked ?? ''}`);
	}

	mkdirSync(outDir, { recursive: true });
	const out = resolve(outDir);
	const published: CertifiedBuild[] = [];
	for (const { lane, dir } of requested) {
		published.push(await publishOne(lane, dir, certifications[lane.id], extras[lane.id], out));
	}
	const catalogPath = join(out, CATALOG_FILE);
	const kept = existsSync(catalogPath)
		? parseCatalog(readFileSync(catalogPath, 'utf8')).builds
		: [];
	const others = kept.filter(
		(b) => !published.some((p) => p.id === b.id && p.workerCommit === b.workerCommit)
	);
	writeFileSync(catalogPath, formatCatalog([...others, ...published]));
	console.log(
		JSON.stringify({
			out,
			published: published.map((b) => ({ id: b.id, bytes: b.bytes, sha256: b.sha256 }))
		})
	);
}

if (import.meta.main) {
	await main(process.argv.slice(2)).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
