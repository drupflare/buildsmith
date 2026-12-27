import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, relative, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
	type BuiltRelease,
	buildRelease,
	configWithoutBuild,
	mainModuleOf,
	parseJsonc,
	RELEASE_LIMITS,
	releaseIdFor,
	shippedAssetPaths,
	uploadMetadata
} from '../src/bake/release';

const execFileAsync = promisify(execFile);

const USAGE = `usage: bun scripts/bundle-release.ts --checkout <baked worker dir> --commit <40 hex>
  --name <release name> --out <dir> [--config wrangler.managed.jsonc]

Writes <out>/releases/<name>-<commit12>/ in the layout the dashboard's bundle reader takes.
It runs the checkout's wrangler as a dry run with the build command removed, so hydrate does not
overwrite the bake. It uploads nothing.`;

const SKIPPED = new Set(['README.md']);

/** Every file under dir as a slash-separated path relative to root, sorted. */
async function walk(root: string, dir = root): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await walk(root, path)));
		else found.push(relative(root, path).split(sep).join('/'));
	}
	return found.sort();
}

async function readModules(outdir: string): Promise<Map<string, Uint8Array>> {
	const modules = new Map<string, Uint8Array>();
	for (const name of await walk(outdir)) {
		if (SKIPPED.has(name) || name.endsWith('.map')) continue;
		modules.set(name, new Uint8Array(await readFile(join(outdir, name))));
	}
	return modules;
}

async function readShippedAssets(checkout: string): Promise<Map<string, Uint8Array>> {
	const assetsDir = join(checkout, 'assets');
	const ignore = await readFile(join(assetsDir, '.assetsignore'), 'utf8');
	const found = new Map<string, Uint8Array>();
	const add = async (rel: string) => {
		found.set(`/${rel}`, new Uint8Array(await readFile(join(assetsDir, rel))));
	};
	for (const path of shippedAssetPaths(ignore)) {
		const rel = posix.normalize(path.replace(/^\/+/, ''));
		const abs = resolve(assetsDir, rel);
		if (rel.startsWith('..') || !abs.startsWith(resolve(assetsDir) + sep)) {
			throw new Error(`${path} leaves the assets directory`);
		}
		if (!existsSync(abs)) continue;
		if ((await stat(abs)).isDirectory()) {
			for (const file of await walk(abs)) await add(posix.join(rel, file));
		} else {
			await add(rel);
		}
	}
	return found;
}

async function dryRunRelease(
	checkout: string,
	config: Record<string, unknown>,
	releaseId: string,
	commit: string
): Promise<BuiltRelease> {
	const mainModule = mainModuleOf(String(config['main']));
	const copy = join(checkout, 'wrangler.release.jsonc');
	const work = await mkdtemp(join(tmpdir(), 'bundle-release-'));
	try {
		await writeFile(copy, configWithoutBuild(config));
		await execFileAsync(
			join(checkout, 'node_modules/.bin/wrangler'),
			['deploy', '--dry-run', `--outdir=${join(work, 'wrangler')}`, '-c', copy],
			{ cwd: checkout, maxBuffer: 64 * 1024 * 1024 }
		);
		return buildRelease(
			{
				releaseId,
				workerCommit: commit,
				mainModule,
				modules: await readModules(join(work, 'wrangler')),
				metadata: uploadMetadata(config, mainModule),
				assets: await readShippedAssets(checkout)
			},
			RELEASE_LIMITS
		);
	} finally {
		await rm(copy, { force: true });
		await rm(work, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			checkout: { type: 'string' },
			commit: { type: 'string' },
			name: { type: 'string' },
			out: { type: 'string' },
			config: { type: 'string' },
			help: { type: 'boolean' }
		},
		strict: true
	});
	if (values.help) {
		console.log(USAGE);
		return;
	}
	const missing = (['checkout', 'commit', 'name', 'out'] as const).find(
		(key) => values[key] === undefined
	);
	if (missing !== undefined) throw new Error(`--${missing} is required\n\n${USAGE}`);
	const checkout = resolve(values.checkout!);
	const out = resolve(values.out!);
	const config = parseJsonc(
		await readFile(join(checkout, values.config ?? 'wrangler.managed.jsonc'), 'utf8')
	);
	const releaseId = releaseIdFor(values.name!, values.commit!);

	const target = join(out, 'releases', releaseId);
	if (existsSync(target) && (await readdir(target)).length > 0) {
		throw new Error(`${target} already has files; choose an empty --out`);
	}

	const { manifest, files } = await dryRunRelease(checkout, config, releaseId, values.commit!);
	for (const [key, bytes] of files) {
		const path = join(out, key);
		await mkdir(resolve(path, '..'), { recursive: true });
		await writeFile(path, bytes);
	}
	const largestModule = Math.max(0, ...manifest.modules.map((m) => m.size));
	const largestAsset = Math.max(0, ...manifest.assets.map((a) => a.size));
	const total =
		manifest.modules.reduce((sum, m) => sum + m.size, 0) +
		manifest.assets.reduce((sum, a) => sum + a.size, 0) +
		manifest.metadata.size;
	console.log(
		`${releaseId}: ${manifest.counts.modules} modules (largest ${largestModule} of ` +
			`${RELEASE_LIMITS.maxModuleBytes} bytes), ${manifest.counts.assets} assets of ` +
			`${RELEASE_LIMITS.maxAssets} (largest ${largestAsset} of ` +
			`${RELEASE_LIMITS.maxAssetBytes} ` +
			`bytes), total ${total} of ${RELEASE_LIMITS.maxTotalBytes} bytes -> ${target}`
	);
}

if (import.meta.main) {
	await main();
}
